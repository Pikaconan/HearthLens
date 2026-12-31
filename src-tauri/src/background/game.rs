use super::capture::CaptureSchedule;
use crate::card_db::CardDb;
use crate::deck_code::decode_deck_string;
use crate::deck_support::{
    is_neutral_or_empty_class, normalize_hero_class, resolve_deck_hero_class,
};
use crate::log_watcher;
use crate::log_watcher::{
    find_latest_session_dir, DecksLogEntry, DecksLogTailer, LoadingScreenTailer, PowerLogTailer,
};
use crate::models::Deck;
use crate::storage::{compute_deck_signature, Storage};
use crate::parser::{parse_log_timestamp_secs, parse_power_line, PowerEvent};
use crate::pending::{flush_pending_matches, submit_match};
use crate::recording_session::finalize_active_recording;
use crate::{app_log, AppState};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

pub(super) fn spawn(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut tailer = PowerLogTailer::default();
        let mut decks_tailer = DecksLogTailer::default();
        let mut loading_tailer = LoadingScreenTailer::default();
        let mut last_timer_tick = std::time::Instant::now();
        let mut capture = CaptureSchedule::new();

        loop {
            let state = app.state::<AppState>();

            // B2: Retry any previously failed match DB writes
            flush_pending_matches(&state, Some(&app));

            // C1: Resolve newest Hearthstone session directory ONCE per poll tick for all 3 tailers
            let (_, latest_session) = find_latest_session_dir();
            if let Some(ref session_dir) = latest_session {
                // D2: Process ALL Hearthstone LoadingScreen.log scene transitions in order so
                // same-poll HUB -> GAMEPLAY never drops the lobby-exit boundary (coalesce UI emit).
                let scene_transitions = loading_tailer.poll_scene_transitions_in(session_dir);
                if !scene_transitions.is_empty() {
                    let db = state.card_db.read().await;
                    {
                        let mut gs = state.game_state.lock().unwrap();
                        for tr in scene_transitions {
                            gs.apply_scene_transition(tr.prev_scene.as_deref(), tr.curr_scene);
                        }
                    }
                    state.publish_game(&app, &db);
                }

                // Sync Hearthstone Decks.log (auto-import/dedup collection & auto-select chosen deck)
                let deck_entries = decks_tailer.poll_entries_in(session_dir);
                if !deck_entries.is_empty() {
                    let db = state.card_db.read().await;
                    sync_decks_from_log(deck_entries, &state, &db, &app);
                }
            }

            // Live Power.log polling (D1: carry session_id & reset signal to GameState)
            let power_batch = if let Some(ref session_dir) = latest_session {
                tailer.poll_batch_in(session_dir)
            } else {
                log_watcher::PowerPollBatch::default()
            };
            if power_batch.session_id.is_some() || power_batch.was_reset {
                let mut gs = state.game_state.lock().unwrap();
                if power_batch.session_id.is_some() {
                    gs.set_log_session_id(power_batch.session_id.clone());
                }
                if power_batch.was_reset {
                    app_log::warn(
                        "log_watcher",
                        "Power.log truncated or replaced; reset signal delivered to GameState",
                    );
                    gs.note_power_log_reset();
                }
            }
            let new_lines = power_batch.lines;
            if !new_lines.is_empty() {
                let db = state.card_db.read().await;
                let mut saved_decks_cache: Option<Vec<Deck>> = None;
                let mut any_event = false;
                for line in new_lines {
                    // If a new CREATE_GAME arrives while a previous match is still in its 4s post-game tail,
                    // already recorded, or after returning to lobby (A3), finalize the previous recording
                    // before starting the next match. Only genuine in-game disconnect/reconnect keeps the
                    // current recording rolling seamlessly in the same MP4!
                    if line.contains("GameState.DebugPrintPower() - CREATE_GAME") {
                        let pending = state.pending_stop_match.lock().unwrap().take();
                        if let Some((mid, _)) = pending {
                            finalize_active_recording(&app, mid).await;
                        } else if state.recorder.lock().unwrap().is_recording() {
                            let prev_closed = {
                                let gs = state.game_state.lock().unwrap();
                                gs.match_recorded || gs.left_match_for_lobby
                            };
                            if prev_closed {
                                finalize_active_recording(&app, None).await;
                            } else if let Ok(rec_mgr) = state.recorder.lock() {
                                rec_mgr.push_marker(0, "PLAYING", true, "断线重连".to_string());
                            }
                        }
                    }
                    if process_log_line(&line, &state, &db, &mut saved_decks_cache, &app) {
                        any_event = true;
                    }
                }
                // C1: Emit a single coalesced UI snapshot after processing the batch
                if any_event {
                    state.publish_game(&app, &db);
                }
            } else if last_timer_tick.elapsed() >= Duration::from_secs(1) {
                last_timer_tick = std::time::Instant::now();
                let in_game = state.game_state.lock().unwrap().in_game;
                if in_game {
                    let db = state.card_db.read().await;
                    state.publish_game(&app, &db);
                }
                let rec_status = state.recorder.lock().unwrap().status();
                if rec_status.recording {
                    let _ = app.emit("recorder-status-updated", &rec_status);
                }
            }

            let _in_game = capture.tick(&state, &app).await;

            tokio::time::sleep(Duration::from_millis(120)).await;
        }
    });
}

/// Process a single parsed Power.log line.
/// Returns `true` if the line produced a recognized PowerEvent (so callers can batch UI snapshots).
fn process_log_line(
    line: &str,
    state: &AppState,
    card_db: &CardDb,
    saved_decks_cache: &mut Option<Vec<Deck>>,
    app: &AppHandle,
) -> bool {
    let Some(event) = parse_power_line(line) else {
        return false;
    };
    let is_create_game = line.contains("CREATE_GAME");
    let step_milestone = match &event {
        PowerEvent::TagChange { tag, value, .. } if tag == "STEP" => {
            if value == "BEGIN_MULLIGAN" {
                Some("BEGIN_MULLIGAN")
            } else if value == "MAIN_READY" {
                Some("MAIN_READY")
            } else {
                None
            }
        }
        _ => None,
    };

    let log_ts_secs = parse_log_timestamp_secs(line);
    let ai_enabled = state.settings.lock().unwrap().ai_advisor_enabled;
    let (in_game, turn, is_player_turn, finished_match) = {
        let mut gs = state.game_state.lock().unwrap();
        if let Some(tod) = log_ts_secs {
            gs.observe_log_timestamp(tod);
        }
        // C1 optimization: only query decks from SQLite when active_deck is unbound
        let decks_slice: &[Deck] = if gs.active_deck.is_some() {
            &[]
        } else {
            let cached = saved_decks_cache.get_or_insert_with(|| {
                state
                    .storage
                    .lock()
                    .ok()
                    .and_then(|s| s.list_decks().ok())
                    .unwrap_or_default()
            });
            cached.as_slice()
        };
        let rec = gs.apply_event(event, card_db, decks_slice);
        if ai_enabled {
            gs.collect_ai_plays(card_db);
        }
        (
            gs.in_game,
            (gs.turn + 1) / 2,
            gs.current_player_id == gs.local_player_id,
            rec,
        )
    };

    // A new game always clears a hotkey-temporary hide so the tracker can never
    // look broken just because the player forgot the overlay was hidden.
    if is_create_game && state.overlay_temp_hidden.load(Ordering::SeqCst) {
        crate::set_overlay_temp_hidden(app, state, false);
    }

    // Only emit turn markers on authoritative STEP milestones (`BEGIN_MULLIGAN` / `MAIN_READY`)
    // where both TURN and CURRENT_PLAYER have already finished updating, avoiding same-timestamp duplicates.
    if let Some(step) = step_milestone {
        if let Ok(rec_mgr) = state.recorder.lock() {
            if rec_mgr.is_recording() && in_game {
                if step == "BEGIN_MULLIGAN" {
                    rec_mgr.push_marker(0, "MULLIGAN", true, "换牌阶段".to_string());
                } else if step == "MAIN_READY" && turn > 0 {
                    let side = if is_player_turn { "我方" } else { "对手" };
                    rec_mgr.push_marker(
                        turn,
                        "PLAYING",
                        is_player_turn,
                        format!("T{} {}", turn, side),
                    );
                }
            }
        }
    }

    if let Some(rec) = finished_match {
        let is_rec = state.recorder.lock().unwrap().is_recording();
        if is_rec {
            // Keep recording 4 more seconds after COMPLETE so victory/explosion animation is captured
            let deadline = Instant::now() + Duration::from_secs(4);
            *state.pending_stop_match.lock().unwrap() = Some((Some(rec.id.clone()), deadline));
        }
        let timeline = ai_enabled.then(|| {
            let mut gs = state.game_state.lock().unwrap();
            let snap = gs.ai_compact_snapshot(card_db);
            crate::ai_advisor::timeline_record(&rec, gs.timeline.finish(snap, &rec))
        });
        submit_match(state, app, rec, timeline);
    }

    if ai_enabled {
        if matches!(step_milestone, Some("BEGIN_MULLIGAN") | Some("MAIN_READY")) {
            let snap = {
                let gs = state.game_state.lock().unwrap();
                gs.ai_compact_snapshot(card_db)
            };
            state
                .game_state
                .lock()
                .unwrap()
                .timeline
                .observe_step(step_milestone.unwrap(), snap);
        }
    } else if is_create_game {
        state.game_state.lock().unwrap().clear_timeline();
    }

    true
}

/// Merge Decks.log entries into storage, preserving valid existing hero classes when the
/// current card DB is incomplete (e.g. startup `builtin-seed`) and cannot resolve them.
/// Returns `(any_saved, selected_deck_id)`.
fn merge_decks_from_log(
    entries: Vec<DecksLogEntry>,
    existing: &mut Vec<Deck>,
    storage: &Storage,
    card_db: &CardDb,
    now: i64,
) -> (bool, Option<String>) {
    let mut any_saved = false;
    let mut selected_id = None;

    for entry in entries {
        let Ok(decoded) = decode_deck_string(&entry.deck_code) else {
            continue;
        };
        let hero_dbf_id = decoded.heroes.first().copied().unwrap_or(637);
        // `resolve_deck_hero_class` itself guards against voting on the incomplete
        // `builtin-seed` card DB: direct hero resolution first, otherwise NEUTRAL.
        let mut hero_class = resolve_deck_hero_class(hero_dbf_id, &decoded.cards, card_db);

        // Deduplicate by Blizzard Deck ID first, then by exact deck_code
        let deterministic_id = entry.hs_deck_id.as_ref().map(|hid| format!("hs-{}", hid));
        let matched_existing = if let Some(ref did) = deterministic_id {
            existing.iter().find(|d| &d.id == did)
        } else {
            None
        }
        .or_else(|| existing.iter().find(|d| d.deck_code == entry.deck_code));

        let (id, created_at, hsguru_deck_id, hsguru_archetype) = if let Some(old) = matched_existing {
            let resolved_neutral = is_neutral_or_empty_class(&hero_class);
            let old_valid = !is_neutral_or_empty_class(&old.hero_class);
            // Anti-degradation: never overwrite a valid existing class with NEUTRAL/empty.
            if resolved_neutral && old_valid {
                if let Some(normalized) = normalize_hero_class(&old.hero_class) {
                    hero_class = normalized;
                }
            }
            // Healing a previously NEUTRAL deck changes its signature only because the class
            // was wrong; inherit existing HSGuru bindings only when the format and full card
            // list (including sideboard) still match the stored build.
            let build_matches = compute_deck_signature(&hero_class, old.format, &old.cards)
                == compute_deck_signature(&hero_class, decoded.format, &decoded.cards);
            let inherited_binding = !resolved_neutral
                && !old_valid
                && build_matches
                && !(old.hsguru_deck_id.is_none() && old.hsguru_archetype.is_none());
            let (did, arch) = if inherited_binding {
                (old.hsguru_deck_id.clone(), old.hsguru_archetype.clone())
            } else {
                (None, None)
            };
            (old.id.clone(), old.created_at, did, arch)
        } else {
            (
                deterministic_id.unwrap_or_else(|| Uuid::new_v4().to_string()),
                now,
                None,
                None,
            )
        };

        let deck = Deck {
            id,
            name: entry.name,
            hero_class,
            format: decoded.format,
            deck_code: entry.deck_code,
            cards: decoded.cards,
            created_at,
            updated_at: now,
            hsguru_deck_id,
            hsguru_archetype,
        };

        if storage.upsert_deck(&deck).is_ok() {
            any_saved = true;
            let saved_deck = storage.get_deck(&deck.id).ok().flatten().unwrap_or(deck);
            if let Some(pos) = existing.iter().position(|d| d.id == saved_deck.id) {
                existing[pos] = saved_deck.clone();
            } else {
                existing.push(saved_deck.clone());
            }
            if entry.is_selected && entry.is_live_event {
                selected_id = Some(saved_deck.id);
            }
        }
    }

    (any_saved, selected_id)
}

fn sync_decks_from_log(
    entries: Vec<DecksLogEntry>,
    state: &AppState,
    card_db: &CardDb,
    app: &AppHandle,
) {
    if entries.is_empty() {
        return;
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    let (any_saved, selected_id, refreshed_decks) = {
        let storage = state.storage.lock().unwrap();
        let mut existing = storage.list_decks().unwrap_or_default();
        let (any_saved, selected_id) =
            merge_decks_from_log(entries, &mut existing, &storage, card_db, now);
        (any_saved, selected_id, existing)
    };

    if any_saved {
        // Release storage before locking GameState, as log processing uses the reverse order.
        {
            let mut gs = state.game_state.lock().unwrap();
            if !gs.in_game {
                if let Some(active) = &mut gs.active_deck {
                    if let Some(saved) = refreshed_decks.into_iter().find(|d| d.id == active.id) {
                        *active = saved;
                    }
                }
            }
        }
        let _ = app.emit("decks-updated", ());
    }

    if let Some(id) = selected_id {
        if state.try_track(app, card_db, Some(&id)).is_err() {
            app_log::warn("decks", "Could not persist tracked deck from log");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::deck_code::{encode_deck_string, DecodedDeck};
    use crate::models::{CardInfo, DeckCardEntry};
    use std::path::PathBuf;

    fn entry(dbf_id: u32, count: u32) -> DeckCardEntry {
        DeckCardEntry {
            dbf_id,
            count,
            sideboard_owner: None,
        }
    }

    fn card_info(dbf_id: u32, card_id: &str, card_class: &str) -> CardInfo {
        CardInfo {
            dbf_id,
            card_id: card_id.to_string(),
            name: format!("卡牌 {}", dbf_id),
            cost: 1,
            card_class: card_class.to_string(),
            rarity: "COMMON".to_string(),
            card_type: "SPELL".to_string(),
            text: String::new(),
            attack: None,
            health: None,
            durability: None,
            armor: None,
            set: "TEST".to_string(),
            mechanics: vec![],
            collectible: true,
            spell_school: None,
            races: vec![],
            classes: vec![],
            referenced_tags: vec![],
            flavor: None,
            artist: None,
            rune_cost: None,
        }
    }

    fn full_card_db() -> CardDb {
        let mut db = CardDb::new(PathBuf::new(), "zhCN");
        db.source = "hearthstonejson".to_string();
        db
    }

    #[test]
    fn test_sync_decks_from_log_never_degrades_existing_class_to_neutral() {
        let storage = Storage::open_in_memory().unwrap();
        // builtin-seed card DB knows none of the deck's unknown cards or hero skin.
        let card_db = CardDb::new(PathBuf::new(), "zhCN");
        let cards = vec![entry(888_801, 2), entry(888_802, 2)];
        let deck_code = encode_deck_string(&DecodedDeck {
            format: 2,
            heroes: vec![999_999],
            cards: cards.clone(),
        });

        let existing_deck = Deck {
            id: "hs-12345".to_string(),
            name: "暗牧".to_string(),
            hero_class: "PRIEST".to_string(),
            format: 2,
            deck_code: deck_code.clone(),
            cards: cards.clone(),
            created_at: 1000,
            updated_at: 1500,
            hsguru_deck_id: Some("hsguru-1".to_string()),
            hsguru_archetype: Some("Shadow Priest".to_string()),
        };
        storage.upsert_deck(&existing_deck).unwrap();
        let mut existing = storage.list_decks().unwrap();

        let log_entry = DecksLogEntry {
            hs_deck_id: Some("12345".to_string()),
            name: "暗牧".to_string(),
            deck_code,
            is_selected: false,
            is_live_event: false,
        };
        let (any_saved, selected) =
            merge_decks_from_log(vec![log_entry], &mut existing, &storage, &card_db, 2000);
        assert!(any_saved);
        assert!(selected.is_none());

        let saved = storage.get_deck("hs-12345").unwrap().unwrap();
        assert_eq!(saved.hero_class, "PRIEST");
        // Signature unchanged => existing HSGuru binding must survive.
        assert_eq!(saved.hsguru_deck_id.as_deref(), Some("hsguru-1"));
        assert_eq!(saved.hsguru_archetype.as_deref(), Some("Shadow Priest"));
    }

    #[test]
    fn test_sync_decks_from_log_creates_new_deck_with_neutral_when_unresolvable() {
        let storage = Storage::open_in_memory().unwrap();
        let card_db = CardDb::new(PathBuf::new(), "zhCN");
        let cards = vec![entry(888_801, 2)];
        let deck_code = encode_deck_string(&DecodedDeck {
            format: 2,
            heroes: vec![999_999],
            cards,
        });
        let mut existing = Vec::new();
        let log_entry = DecksLogEntry {
            hs_deck_id: Some("999".to_string()),
            name: "未知套牌".to_string(),
            deck_code,
            is_selected: false,
            is_live_event: false,
        };
        let (any_saved, _) =
            merge_decks_from_log(vec![log_entry], &mut existing, &storage, &card_db, 3000);
        assert!(any_saved);
        let saved = storage.get_deck("hs-999").unwrap().unwrap();
        assert_eq!(saved.hero_class, "NEUTRAL");
    }

    // Regression: the 30-card Hunter deck from the review report. Hero `HERO_05a=2826`
    // is unknown to both the seed DB and the static table; seed card `69603` is
    // mislabelled MAGE in `builtin-seed`, which must never cause a class overwrite.
    const HUNTER_SKIN_DECK_CODE: &str =
        "AAECAYoWAA+pnwSqnwTjnwTknwS7oAS/oASJ1ATg+AWD5gaE5gaukgevkgeq3wfu+Qeh/QcA";

    #[test]
    fn test_builtin_seed_never_votes_misjudged_hunter_skin_and_full_db_heals() {
        let storage = Storage::open_in_memory().unwrap();
        let seed_db = CardDb::new(PathBuf::new(), "zhCN");
        assert_eq!(seed_db.source, "builtin-seed");

        let decoded = decode_deck_string(HUNTER_SKIN_DECK_CODE).unwrap();
        assert_eq!(decoded.heroes, vec![2826]);
        assert!(decoded.cards.iter().any(|c| c.dbf_id == 69603));

        // Existing valid HUNTER deck with both HSGuru bindings.
        let existing_deck = Deck {
            id: "hs-77".to_string(),
            name: "猎人皮肤套牌".to_string(),
            hero_class: "HUNTER".to_string(),
            format: decoded.format,
            deck_code: HUNTER_SKIN_DECK_CODE.to_string(),
            cards: decoded.cards.clone(),
            created_at: 1000,
            updated_at: 1500,
            hsguru_deck_id: Some("hsguru-hunter".to_string()),
            hsguru_archetype: Some("Secret Hunter".to_string()),
        };
        storage.upsert_deck(&existing_deck).unwrap();
        let mut existing = storage.list_decks().unwrap();

        let existing_entry = DecksLogEntry {
            hs_deck_id: Some("77".to_string()),
            name: "猎人皮肤套牌".to_string(),
            deck_code: HUNTER_SKIN_DECK_CODE.to_string(),
            is_selected: false,
            is_live_event: false,
        };
        // New deck using the same Hunter skin hero and mislabelled seed card, but a distinct
        // list so it does not deduplicate against the existing deck_code above.
        let mut new_cards = decoded.cards.clone();
        new_cards.push(entry(123_456, 1));
        let new_code = encode_deck_string(&DecodedDeck {
            format: decoded.format,
            heroes: vec![2826],
            cards: new_cards,
        });
        let new_entry = DecksLogEntry {
            hs_deck_id: Some("78".to_string()),
            name: "猎人新套牌".to_string(),
            deck_code: new_code,
            is_selected: false,
            is_live_event: false,
        };
        merge_decks_from_log(
            vec![existing_entry, new_entry],
            &mut existing,
            &storage,
            &seed_db,
            2000,
        );

        let saved = storage.get_deck("hs-77").unwrap().unwrap();
        assert_eq!(saved.hero_class, "HUNTER", "seed DB must not vote to MAGE");
        assert_eq!(saved.hsguru_deck_id.as_deref(), Some("hsguru-hunter"));
        assert_eq!(saved.hsguru_archetype.as_deref(), Some("Secret Hunter"));

        let created = storage.get_deck("hs-78").unwrap().unwrap();
        assert_eq!(created.hero_class, "NEUTRAL");

        // Full card DB arrives -> NEUTRAL deck self-heals to HUNTER.
        let mut full_db = full_card_db();
        full_db.insert_card_for_test(card_info(2826, "HERO_05a", "HUNTER"));
        let repaired = crate::deck_support::repair_neutral_decks_in_storage(&storage, &full_db);
        assert_eq!(repaired, vec![("hs-78".to_string(), "HUNTER".to_string())]);
        assert_eq!(
            storage.get_deck("hs-78").unwrap().unwrap().hero_class,
            "HUNTER"
        );
        // Already-valid deck stays untouched.
        assert_eq!(
            storage.get_deck("hs-77").unwrap().unwrap().hero_class,
            "HUNTER"
        );
    }

    #[test]
    fn test_builtin_seed_still_applies_reliable_hero_class_change() {
        let storage = Storage::open_in_memory().unwrap();
        let seed_db = CardDb::new(PathBuf::new(), "zhCN");
        let cards = vec![entry(613, 2)];
        let old_code = encode_deck_string(&DecodedDeck {
            format: 2,
            heroes: vec![813],
            cards: cards.clone(),
        });
        let new_code = encode_deck_string(&DecodedDeck {
            format: 2,
            heroes: vec![637],
            cards,
        });
        let existing_deck = Deck {
            id: "hs-88".to_string(),
            name: "换英雄".to_string(),
            hero_class: "PRIEST".to_string(),
            format: 2,
            deck_code: old_code,
            cards: vec![entry(613, 2)],
            created_at: 1000,
            updated_at: 1500,
            hsguru_deck_id: Some("hsguru-old".to_string()),
            hsguru_archetype: Some("Old Archetype".to_string()),
        };
        storage.upsert_deck(&existing_deck).unwrap();
        let mut existing = storage.list_decks().unwrap();
        let log_entry = DecksLogEntry {
            hs_deck_id: Some("88".to_string()),
            name: "换英雄".to_string(),
            deck_code: new_code,
            is_selected: false,
            is_live_event: false,
        };
        merge_decks_from_log(vec![log_entry], &mut existing, &storage, &seed_db, 2000);
        let saved = storage.get_deck("hs-88").unwrap().unwrap();
        assert_eq!(saved.hero_class, "MAGE");
        // Class change invalidates stale HSGuru bindings.
        assert_eq!(saved.hsguru_deck_id, None);
        assert_eq!(saved.hsguru_archetype, None);
    }

    fn neutral_deck_with_binding(cards: Vec<DeckCardEntry>, format: u32) -> Deck {
        let code = encode_deck_string(&DecodedDeck {
            format,
            heroes: vec![813],
            cards: cards.clone(),
        });
        Deck {
            id: "hs-1".to_string(),
            name: "暗牧".to_string(),
            hero_class: "NEUTRAL".to_string(),
            format,
            deck_code: code,
            cards,
            created_at: 1000,
            updated_at: 1500,
            hsguru_deck_id: Some("hsguru-1".to_string()),
            hsguru_archetype: Some("Shadow Priest".to_string()),
        }
    }

    #[test]
    fn test_merge_heal_inherits_hsguru_only_when_build_matches() {
        let full_db = full_card_db();

        // Same format + full card list -> bindings preserved.
        let storage = Storage::open_in_memory().unwrap();
        storage
            .upsert_deck(&neutral_deck_with_binding(vec![entry(613, 2)], 2))
            .unwrap();
        let mut existing = storage.list_decks().unwrap();
        let same_code = encode_deck_string(&DecodedDeck {
            format: 2,
            heroes: vec![813],
            cards: vec![entry(613, 2)],
        });
        merge_decks_from_log(
            vec![DecksLogEntry {
                hs_deck_id: Some("1".to_string()),
                name: "暗牧".to_string(),
                deck_code: same_code,
                is_selected: false,
                is_live_event: false,
            }],
            &mut existing,
            &storage,
            &full_db,
            2000,
        );
        let saved = storage.get_deck("hs-1").unwrap().unwrap();
        assert_eq!(saved.hero_class, "PRIEST");
        assert_eq!(saved.hsguru_deck_id.as_deref(), Some("hsguru-1"));
        assert_eq!(saved.hsguru_archetype.as_deref(), Some("Shadow Priest"));

        // Card swap -> bindings cleared.
        let storage = Storage::open_in_memory().unwrap();
        storage
            .upsert_deck(&neutral_deck_with_binding(vec![entry(613, 2)], 2))
            .unwrap();
        let mut existing = storage.list_decks().unwrap();
        let swapped_code = encode_deck_string(&DecodedDeck {
            format: 2,
            heroes: vec![813],
            cards: vec![entry(69707, 2)],
        });
        merge_decks_from_log(
            vec![DecksLogEntry {
                hs_deck_id: Some("1".to_string()),
                name: "暗牧".to_string(),
                deck_code: swapped_code,
                is_selected: false,
                is_live_event: false,
            }],
            &mut existing,
            &storage,
            &full_db,
            2000,
        );
        let saved = storage.get_deck("hs-1").unwrap().unwrap();
        assert_eq!(saved.hero_class, "PRIEST");
        assert_eq!(saved.hsguru_deck_id, None);
        assert_eq!(saved.hsguru_archetype, None);

        // Format change -> bindings cleared.
        let storage = Storage::open_in_memory().unwrap();
        storage
            .upsert_deck(&neutral_deck_with_binding(vec![entry(613, 2)], 2))
            .unwrap();
        let mut existing = storage.list_decks().unwrap();
        let wild_code = encode_deck_string(&DecodedDeck {
            format: 1,
            heroes: vec![813],
            cards: vec![entry(613, 2)],
        });
        merge_decks_from_log(
            vec![DecksLogEntry {
                hs_deck_id: Some("1".to_string()),
                name: "暗牧".to_string(),
                deck_code: wild_code,
                is_selected: false,
                is_live_event: false,
            }],
            &mut existing,
            &storage,
            &full_db,
            2000,
        );
        let saved = storage.get_deck("hs-1").unwrap().unwrap();
        assert_eq!(saved.hero_class, "PRIEST");
        assert_eq!(saved.hsguru_deck_id, None);
        assert_eq!(saved.hsguru_archetype, None);
    }
}
