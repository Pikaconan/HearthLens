use crate::card_db::CardDb;
use crate::deck_code::{decode_deck_string, extract_deck_code, extract_deck_name_from_text};
use crate::models;
use crate::models::{
    class_display_zh, hero_card_id_to_class, hero_dbf_to_class, CardInfo, DecodedDeckPreview,
    DeckCardEntry, ResolvedDeckCard, ResolvedDeckDetail, SideboardGroup,
};
use crate::storage::Storage;
use crate::AppState;
use std::collections::BTreeMap;
use tauri::{AppHandle, Emitter};

/// Normalize a raw class string to its canonical uppercase form.
/// Returns `None` for empty/whitespace-only values and any casing/whitespace variant of `NEUTRAL`.
pub(crate) fn normalize_hero_class(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("NEUTRAL") {
        None
    } else {
        Some(trimmed.to_uppercase())
    }
}

/// True when the class is empty, whitespace-only, or any variant of `NEUTRAL`.
pub(crate) fn is_neutral_or_empty_class(raw: &str) -> bool {
    normalize_hero_class(raw).is_none()
}

/// Collect weighted class votes from a slice of deck card entries.
/// `multi_class = false`: only unambiguous single-class cards (`classes.len() <= 1` with a
/// concrete `card_class`) vote. `multi_class = true`: each concrete class listed in `classes`
/// receives the entry's count.
fn collect_class_votes(
    entries: &[&DeckCardEntry],
    card_db: &CardDb,
    multi_class: bool,
) -> BTreeMap<String, u32> {
    let mut votes: BTreeMap<String, u32> = BTreeMap::new();
    for entry in entries {
        if entry.count == 0 {
            continue;
        }
        let Some(info) = card_db.get_by_dbf(entry.dbf_id) else {
            continue;
        };
        if !multi_class {
            if info.classes.len() <= 1 {
                if let Some(class) = normalize_hero_class(&info.card_class) {
                    *votes.entry(class).or_insert(0) += entry.count;
                }
            }
        } else {
            for class in &info.classes {
                if let Some(class) = normalize_hero_class(class) {
                    *votes.entry(class).or_insert(0) += entry.count;
                }
            }
        }
    }
    votes
}

/// Pick the highest-vote class; ties break deterministically by lexicographic class name
/// (the smallest name wins because votes are stored in a `BTreeMap`).
fn pick_winner(votes: &BTreeMap<String, u32>) -> Option<String> {
    let mut best: Option<(&String, u32)> = None;
    for (class, count) in votes {
        if best.map_or(true, |(_, best_count)| *count > best_count) {
            best = Some((class, *count));
        }
    }
    best.map(|(class, _)| class.clone())
}

fn vote_cards(entries: &[&DeckCardEntry], card_db: &CardDb) -> Option<String> {
    let single = collect_class_votes(entries, card_db, false);
    if let Some(winner) = pick_winner(&single) {
        return Some(winner);
    }
    let multi = collect_class_votes(entries, card_db, true);
    pick_winner(&multi)
}

/// Resolve a class using only authoritative hero data (card DB hero entry or the static
/// hero DBF table), never falling back to card-list voting. Safe to call while `card_db`
/// is still the incomplete `builtin-seed` dataset.
pub(crate) fn resolve_deck_hero_class_direct(hero_dbf_id: u32, card_db: &CardDb) -> String {
    if let Some(info) = card_db.get_by_dbf(hero_dbf_id) {
        if let Some(class) = normalize_hero_class(&info.card_class) {
            return class;
        }
        if let Some(class) = hero_card_id_to_class(&info.card_id) {
            return class.to_string();
        }
    }
    let mapped = hero_dbf_to_class(hero_dbf_id);
    if mapped != "NEUTRAL" {
        return mapped.to_string();
    }
    "NEUTRAL".to_string()
}

pub(crate) fn resolve_deck_hero_class(
    hero_dbf_id: u32,
    cards: &[models::DeckCardEntry],
    card_db: &CardDb,
) -> String {
    // 1+2. Authoritative hero / skin resolution first.
    let direct = resolve_deck_hero_class_direct(hero_dbf_id, card_db);
    if !is_neutral_or_empty_class(&direct) {
        return direct;
    }
    // While the card DB is still the incomplete offline seed (startup before the full
    // HearthstoneJSON cache loads), card-list voting against stale seed class data is
    // unreliable (e.g. a real Hunter trap mislabelled MAGE). Leave the deck NEUTRAL so
    // `repair_neutral_decks` can resolve it accurately once the full card DB is ready.
    if card_db.source == "builtin-seed" {
        return "NEUTRAL".to_string();
    }
    // 3. Infer from the deck list: mainboard first, sideboard only if the mainboard has no clue.
    let mainboard: Vec<&DeckCardEntry> = cards
        .iter()
        .filter(|entry| entry.sideboard_owner.is_none())
        .collect();
    if let Some(winner) = vote_cards(&mainboard, card_db) {
        return winner;
    }
    let sideboard: Vec<&DeckCardEntry> = cards
        .iter()
        .filter(|entry| entry.sideboard_owner.is_some())
        .collect();
    if let Some(winner) = vote_cards(&sideboard, card_db) {
        return winner;
    }
    "NEUTRAL".to_string()
}

/// Repair every stored deck whose `hero_class` is empty or `"NEUTRAL"`.
/// Returns `(deck_id, resolved_class)` for each deck that was successfully updated.
pub(crate) fn repair_neutral_decks_in_storage(
    storage: &Storage,
    card_db: &CardDb,
) -> Vec<(String, String)> {
    let decks = storage.list_decks().unwrap_or_default();
    let mut repaired = Vec::new();
    for deck in decks {
        if !is_neutral_or_empty_class(&deck.hero_class) {
            continue;
        }
        let hero_dbf_id = extract_deck_code(&deck.deck_code)
            .and_then(|code| decode_deck_string(&code).ok())
            .and_then(|decoded| decoded.heroes.first().copied())
            .unwrap_or(0);
        let resolved = resolve_deck_hero_class(hero_dbf_id, &deck.cards, card_db);
        if is_neutral_or_empty_class(&resolved) {
            continue;
        }
        if storage
            .update_deck_hero_class(&deck.id, &resolved)
            .unwrap_or(false)
        {
            repaired.push((deck.id, resolved));
        }
    }
    repaired
}

/// Self-heal existing `"NEUTRAL"` decks once a full card database is available.
///
/// Lock discipline: the storage mutex is released before the game-state mutex is taken,
/// and `card_db` must be passed in by the caller (never acquire `card_db.write()` here).
pub(crate) fn repair_neutral_decks(
    state: &AppState,
    card_db: &CardDb,
    app: Option<&AppHandle>,
) -> usize {
    let repaired = {
        let storage = state.storage.lock().unwrap();
        repair_neutral_decks_in_storage(&storage, card_db)
    };
    if repaired.is_empty() {
        return 0;
    }
    {
        let mut gs = state.game_state.lock().unwrap();
        if let Some(active) = &mut gs.active_deck {
            if let Some((_, new_class)) = repaired.iter().find(|(id, _)| id == &active.id) {
                if is_neutral_or_empty_class(&active.hero_class) {
                    active.hero_class = new_class.clone();
                }
            }
        }
    }
    if let Some(app) = app {
        let _ = app.emit("decks-updated", ());
        state.publish_game(app, card_db);
    }
    repaired.len()
}

/// Resolve mainboard entries (aggregated by dbfId) into display cards sorted by cost/name.
pub(crate) fn resolve_main_cards(
    cards: &[DeckCardEntry],
    card_db: &CardDb,
) -> Vec<ResolvedDeckCard> {
    let mut counts: BTreeMap<u32, u32> = BTreeMap::new();
    for entry in cards.iter().filter(|c| c.sideboard_owner.is_none()) {
        if entry.count > 0 {
            *counts.entry(entry.dbf_id).or_insert(0) += entry.count;
        }
    }
    let mut resolved: Vec<ResolvedDeckCard> = counts
        .into_iter()
        .map(|(dbf_id, count)| {
            let info = card_db.get_by_dbf(dbf_id);
            let card_id = info
                .map(|c| c.card_id.clone())
                .unwrap_or_else(|| format!("DBF_{}", dbf_id));
            ResolvedDeckCard::from_card_info(
                dbf_id,
                card_id,
                format!("卡牌 #{}", dbf_id),
                info,
                count,
                count as i32,
                false,
            )
        })
        .collect();
    resolved.sort_by(|a, b| {
        a.cost
            .cmp(&b.cost)
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.dbf_id.cmp(&b.dbf_id))
    });
    resolved
}

/// Group sideboard entries by `sideboard_owner` (stable ordering by owner dbfId).
pub(crate) fn resolve_sideboards(
    cards: &[DeckCardEntry],
    card_db: &CardDb,
) -> Vec<SideboardGroup> {
    let mut grouped: BTreeMap<u32, Vec<ResolvedDeckCard>> = BTreeMap::new();
    let mut counts: BTreeMap<(u32, u32), u32> = BTreeMap::new();
    for entry in cards.iter().filter(|c| c.sideboard_owner.is_some()) {
        if entry.count == 0 {
            continue;
        }
        let owner = entry.sideboard_owner.unwrap();
        *counts.entry((owner, entry.dbf_id)).or_insert(0) += entry.count;
    }
    for ((owner, dbf_id), count) in counts {
        let info = card_db.get_by_dbf(dbf_id);
        let card_id = info
            .map(|c| c.card_id.clone())
            .unwrap_or_else(|| format!("DBF_{}", dbf_id));
        let resolved = ResolvedDeckCard::from_card_info(
            dbf_id,
            card_id,
            format!("卡牌 #{}", dbf_id),
            info,
            count,
            count as i32,
            false,
        );
        grouped.entry(owner).or_default().push(resolved);
    }
    grouped
        .into_iter()
        .map(|(owner_dbf_id, mut cards)| {
            cards.sort_by(|a, b| {
                a.cost
                    .cmp(&b.cost)
                    .then_with(|| a.name.cmp(&b.name))
                    .then_with(|| a.dbf_id.cmp(&b.dbf_id))
            });
            let owner_info = card_db.get_by_dbf(owner_dbf_id);
            SideboardGroup {
                owner_dbf_id,
                owner_card_id: owner_info
                    .map(|c| c.card_id.clone())
                    .unwrap_or_else(|| format!("DBF_{}", owner_dbf_id)),
                owner_name: owner_info
                    .map(|c| c.name.clone())
                    .unwrap_or_else(|| format!("卡牌 #{}", owner_dbf_id)),
                cards,
            }
        })
        .collect()
}

/// Build the full resolved deck detail (mainboard + grouped sideboards + metadata).
pub(crate) fn build_resolved_deck_detail(
    deck_id: Option<String>,
    name: String,
    hero_class: String,
    hero_dbf_id: u32,
    format: u32,
    deck_code: String,
    cards: Vec<DeckCardEntry>,
    card_db: &CardDb,
) -> ResolvedDeckDetail {
    let resolved_cards = resolve_main_cards(&cards, card_db);
    let sideboards = resolve_sideboards(&cards, card_db);
    let total_cards: u32 = resolved_cards.iter().map(|c| c.count).sum();
    let unknown_card_count: u32 = cards
        .iter()
        .filter(|c| c.count > 0 && card_db.get_by_dbf(c.dbf_id).is_none())
        .map(|c| c.count)
        .sum();
    let mut seen: BTreeMap<u32, CardInfo> = BTreeMap::new();
    for entry in &cards {
        if entry.count == 0 || seen.contains_key(&entry.dbf_id) {
            continue;
        }
        if let Some(info) = card_db.get_by_dbf(entry.dbf_id) {
            seen.insert(entry.dbf_id, info.clone());
        }
    }
    let card_infos: Vec<CardInfo> = seen.into_values().collect();
    ResolvedDeckDetail {
        deck_id,
        name,
        hero_class,
        hero_dbf_id,
        format,
        deck_code,
        cards,
        resolved_cards,
        sideboards,
        total_cards,
        is_standard: format == 2,
        unknown_card_count,
        card_infos,
    }
}

/// Build full detail from a stored deck row (used by `resolve_deck_detail` with `deck_id`).
pub(crate) fn build_deck_detail_from_stored(
    deck: &models::Deck,
    card_db: &CardDb,
) -> ResolvedDeckDetail {
    let decoded = extract_deck_code(&deck.deck_code).and_then(|c| decode_deck_string(&c).ok());
    let hero_dbf_id = decoded
        .as_ref()
        .and_then(|d| d.heroes.first().copied())
        .filter(|id| *id > 0)
        .or_else(|| crate::deck_builder::class_to_default_hero_dbf(&deck.hero_class))
        .unwrap_or(637);
    let deck_code = extract_deck_code(&deck.deck_code).unwrap_or_else(|| deck.deck_code.clone());
    let hero_class = match normalize_hero_class(&deck.hero_class) {
        Some(class) => class,
        None => resolve_deck_hero_class(hero_dbf_id, &deck.cards, card_db),
    };
    build_resolved_deck_detail(
        Some(deck.id.clone()),
        deck.name.clone(),
        hero_class,
        hero_dbf_id,
        deck.format,
        deck_code,
        deck.cards.clone(),
        card_db,
    )
}

/// Parse pasted raw text (deck code with optional `###` header comments) into full detail.
pub(crate) fn build_deck_detail_from_raw(
    raw_text: &str,
    card_db: &CardDb,
) -> Result<ResolvedDeckDetail, String> {
    let code = extract_deck_code(raw_text)
        .ok_or_else(|| "未检测到有效的炉石卡组代码（需以 AAE 开头）".to_string())?;
    let decoded = decode_deck_string(&code)?;
    let hero_dbf_id = decoded.heroes.first().copied().unwrap_or(637);
    let hero_class = resolve_deck_hero_class(hero_dbf_id, &decoded.cards, card_db);
    let mode_zh = if decoded.format == 2 { "标准" } else { "狂野" };
    let name = extract_deck_name_from_text(raw_text)
        .unwrap_or_else(|| format!("{}{}", mode_zh, class_display_zh(&hero_class)));
    Ok(build_resolved_deck_detail(
        None,
        name,
        hero_class,
        hero_dbf_id,
        decoded.format,
        code,
        decoded.cards,
        card_db,
    ))
}

pub(crate) fn build_decoded_preview(
    raw_text: &str,
    card_db: &CardDb,
) -> Result<DecodedDeckPreview, String> {
    let code = extract_deck_code(raw_text)
        .ok_or_else(|| "未检测到有效的炉石卡组代码（需以 AAE 开头）".to_string())?;
    let decoded = decode_deck_string(&code)?;
    let hero_dbf_id = decoded.heroes.first().copied().unwrap_or(637);
    let hero_class = resolve_deck_hero_class(hero_dbf_id, &decoded.cards, card_db);

    let mut resolved_cards: Vec<ResolvedDeckCard> = decoded
        .cards
        .iter()
        .filter(|c| c.sideboard_owner.is_none())
        .map(|entry| {
            let info = card_db.get_by_dbf(entry.dbf_id);
            let card_id = info
                .map(|c| c.card_id.clone())
                .unwrap_or_else(|| format!("DBF_{}", entry.dbf_id));
            ResolvedDeckCard::from_card_info(
                entry.dbf_id,
                card_id,
                format!("卡牌 #{}", entry.dbf_id),
                info,
                entry.count,
                entry.count as i32,
                false,
            )
        })
        .collect();
    resolved_cards.sort_by(|a, b| a.cost.cmp(&b.cost).then_with(|| a.name.cmp(&b.name)));

    let total_cards: u32 = resolved_cards.iter().map(|c| c.count).sum();
    let suggested_name = extract_deck_name_from_text(raw_text).unwrap_or_else(|| {
        let mode = if decoded.format == 2 {
            "标准"
        } else {
            "狂野"
        };
        format!("{}{}", mode, class_display_zh(&hero_class))
    });

    Ok(DecodedDeckPreview {
        format: decoded.format,
        hero_dbf_id,
        hero_class,
        deck_code: code,
        cards: decoded.cards,
        resolved_cards,
        total_cards,
        suggested_name,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::deck_code::{encode_deck_string, DecodedDeck};
    use crate::models::{CardInfo, Deck};
    use crate::storage::compute_deck_signature;
    use std::path::PathBuf;

    fn empty_db() -> CardDb {
        let mut db = CardDb::new(PathBuf::new(), "zhCN");
        // Non-seed test fixture so card-list voting paths are exercised.
        db.source = "disk-cache".to_string();
        db
    }

    fn seed_db() -> CardDb {
        let db = CardDb::new(PathBuf::new(), "zhCN");
        assert_eq!(db.source, "builtin-seed");
        db
    }

    fn card(
        dbf_id: u32,
        card_id: &str,
        card_class: &str,
        classes: &[&str],
    ) -> CardInfo {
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
            classes: classes.iter().map(|s| s.to_string()).collect(),
            referenced_tags: vec![],
            flavor: None,
            artist: None,
            rune_cost: None,
        }
    }

    fn entry(dbf_id: u32, count: u32) -> DeckCardEntry {
        DeckCardEntry {
            dbf_id,
            count,
            sideboard_owner: None,
        }
    }

    #[test]
    fn test_builtin_seed_disables_card_voting_but_keeps_direct_hero_resolution() {
        let seed = seed_db();
        // Seed card 69603 is mislabelled MAGE; hero 2826 is unknown to seed/static table.
        // Voting must not run under builtin-seed -> stays NEUTRAL.
        let cards = vec![entry(69603, 2), entry(69604, 2)];
        assert_eq!(resolve_deck_hero_class(2826, &cards, &seed), "NEUTRAL");

        // Static-table hits still resolve directly under builtin-seed.
        assert_eq!(resolve_deck_hero_class(813, &cards, &seed), "PRIEST");
        assert_eq!(resolve_deck_hero_class(637, &cards, &seed), "MAGE");
    }

    #[test]
    fn test_manual_import_under_builtin_seed_then_heals_with_full_db() {
        let seed = seed_db();
        let raw = "AAECAYoWAA+pnwSqnwTjnwTknwS7oAS/oASJ1ATg+AWD5gaE5gaukgevkgeq3wfu+Qeh/QcA";
        let preview = build_decoded_preview(raw, &seed).unwrap();
        assert_eq!(preview.hero_dbf_id, 2826);
        assert_eq!(preview.hero_class, "NEUTRAL");

        let storage = Storage::open_in_memory().unwrap();
        let deck = Deck {
            id: "deck-manual-import".to_string(),
            name: "手动导入猎人".to_string(),
            hero_class: preview.hero_class.clone(),
            format: preview.format,
            deck_code: preview.deck_code.clone(),
            cards: preview.cards.clone(),
            created_at: 100,
            updated_at: 200,
            hsguru_deck_id: None,
            hsguru_archetype: None,
        };
        storage.upsert_deck(&deck).unwrap();

        // Full non-seed card DB arrives (hero + real Hunter card).
        let mut full = empty_db();
        full.source = "hearthstonejson".to_string();
        full.insert_card_for_test(card(2826, "HERO_05a", "HUNTER", &[]));
        full.insert_card_for_test(card(69603, "CORE_EX1_610", "HUNTER", &[]));
        let repaired = repair_neutral_decks_in_storage(&storage, &full);
        assert_eq!(
            repaired,
            vec![("deck-manual-import".to_string(), "HUNTER".to_string())]
        );
        let saved = storage.get_deck("deck-manual-import").unwrap().unwrap();
        assert_eq!(saved.hero_class, "HUNTER");
        assert_eq!(saved.updated_at, 200);
        assert!(repair_neutral_decks_in_storage(&storage, &full).is_empty());
    }

    #[test]
    fn test_resolve_skin_hero_directly_in_card_db() {
        let mut db = empty_db();
        db.insert_card_for_test(card(70001, "HERO_09z", "PRIEST", &[]));
        assert_eq!(resolve_deck_hero_class(70001, &[], &db), "PRIEST");

        // Neutral card_class falls back to the card id prefix.
        db.insert_card_for_test(card(70002, "HERO_08z", "NEUTRAL", &[]));
        assert_eq!(resolve_deck_hero_class(70002, &[], &db), "MAGE");
    }

    #[test]
    fn test_resolve_uses_corrected_static_hero_table() {
        let db = empty_db();
        assert_eq!(resolve_deck_hero_class(813, &[], &db), "PRIEST");
        assert_eq!(resolve_deck_hero_class(57767, &[], &db), "PRIEST");
        assert_eq!(resolve_deck_hero_class(57751, &[], &db), "WARRIOR");
        assert_eq!(resolve_deck_hero_class(57753, &[], &db), "SHAMAN");
        assert_eq!(resolve_deck_hero_class(57755, &[], &db), "ROGUE");
        assert_eq!(resolve_deck_hero_class(57757, &[], &db), "PALADIN");
        assert_eq!(resolve_deck_hero_class(57759, &[], &db), "HUNTER");
        assert_eq!(resolve_deck_hero_class(57761, &[], &db), "DRUID");
        assert_eq!(resolve_deck_hero_class(57763, &[], &db), "WARLOCK");
        assert_eq!(resolve_deck_hero_class(57765, &[], &db), "MAGE");
        assert_eq!(resolve_deck_hero_class(56550, &[], &db), "DEMONHUNTER");
        assert_eq!(resolve_deck_hero_class(78065, &[], &db), "DEATHKNIGHT");
    }

    #[test]
    fn test_resolve_unknown_skin_hero_by_weighted_mainboard_votes() {
        let mut db = empty_db();
        db.insert_card_for_test(card(1001, "PRIEST_1", "PRIEST", &[]));
        db.insert_card_for_test(card(1002, "PRIEST_2", "PRIEST", &[]));
        db.insert_card_for_test(card(1003, "WARRIOR_1", "WARRIOR", &[]));
        db.insert_card_for_test(card(1004, "NEUTRAL_1", "NEUTRAL", &[]));

        let cards = vec![
            entry(1001, 2),
            entry(1002, 2),
            entry(1003, 2),
            entry(1004, 2),
        ];
        assert_eq!(resolve_deck_hero_class(999_999, &cards, &db), "PRIEST");
    }

    #[test]
    fn test_resolve_prefers_single_class_cards_over_multiclass() {
        let mut db = empty_db();
        db.insert_card_for_test(card(2001, "WARRIOR_1", "WARRIOR", &[]));
        db.insert_card_for_test(card(
            2002,
            "DUAL_1",
            "NEUTRAL",
            &["MAGE", "PRIEST"],
        ));
        let cards = vec![entry(2001, 1), entry(2002, 2)];
        assert_eq!(resolve_deck_hero_class(999_999, &cards, &db), "WARRIOR");
    }

    #[test]
    fn test_resolve_multiclass_votes_and_deterministic_tiebreak() {
        let mut db = empty_db();
        db.insert_card_for_test(card(3001, "DUAL_1", "NEUTRAL", &["PRIEST", "MAGE"]));
        // Equal votes -> lexicographically smallest class wins ("MAGE" < "PRIEST").
        let tie_cards = vec![entry(3001, 2)];
        assert_eq!(
            resolve_deck_hero_class(999_999, &tie_cards, &db),
            "MAGE"
        );

        // Weighted multiclass votes pick the strict majority.
        db.insert_card_for_test(card(3002, "PRIEST_ONLY_CLASSES", "NEUTRAL", &["PRIEST"]));
        let majority_cards = vec![entry(3001, 2), entry(3002, 2)];
        assert_eq!(
            resolve_deck_hero_class(999_999, &majority_cards, &db),
            "PRIEST"
        );
    }

    #[test]
    fn test_resolve_falls_back_to_sideboard_when_mainboard_has_no_clue() {
        let mut db = empty_db();
        db.insert_card_for_test(card(4001, "NEUTRAL_1", "NEUTRAL", &[]));
        db.insert_card_for_test(card(4002, "PRIEST_1", "PRIEST", &[]));
        let cards = vec![
            entry(4001, 2),
            DeckCardEntry {
                dbf_id: 4002,
                count: 2,
                sideboard_owner: Some(4001),
            },
        ];
        assert_eq!(resolve_deck_hero_class(999_999, &cards, &db), "PRIEST");
    }

    #[test]
    fn test_resolve_empty_or_neutral_only_falls_back_to_neutral() {
        let mut db = empty_db();
        db.insert_card_for_test(card(5001, "NEUTRAL_1", "NEUTRAL", &[]));
        let cards = vec![entry(5001, 2), entry(404_404, 2)];
        assert_eq!(resolve_deck_hero_class(0, &cards, &db), "NEUTRAL");
        assert_eq!(resolve_deck_hero_class(999_999, &[], &db), "NEUTRAL");
    }

    fn test_deck(
        id: &str,
        name: &str,
        format: u32,
        hero_dbf_id: u32,
        cards: Vec<DeckCardEntry>,
        updated_at: i64,
        hsguru_deck_id: Option<&str>,
        hsguru_archetype: Option<&str>,
    ) -> Deck {
        let deck_code = encode_deck_string(&DecodedDeck {
            format,
            heroes: vec![hero_dbf_id],
            cards: cards.clone(),
        });
        Deck {
            id: id.to_string(),
            name: name.to_string(),
            hero_class: "NEUTRAL".to_string(),
            format,
            deck_code,
            cards,
            created_at: updated_at - 10,
            updated_at,
            hsguru_deck_id: hsguru_deck_id.map(|s| s.to_string()),
            hsguru_archetype: hsguru_archetype.map(|s| s.to_string()),
        }
    }

    #[test]
    fn test_repair_neutral_decks_heals_existing_rows_without_touching_metadata() {
        let storage = Storage::open_in_memory().unwrap();
        let mut db = empty_db();
        db.insert_card_for_test(card(6001, "PRIEST_1", "PRIEST", &[]));
        db.insert_card_for_test(card(6002, "PRIEST_2", "PRIEST", &[]));
        db.insert_card_for_test(card(6003, "WARRIOR_1", "WARRIOR", &[]));
        db.insert_card_for_test(card(6004, "WARLOCK_1", "WARLOCK", &[]));

        // 1. 暗牧: priest base hero + priest cards.
        let shadow_priest = test_deck(
            "deck-shadow-priest",
            "暗牧",
            2,
            813,
            vec![entry(6001, 2), entry(6002, 2)],
            111,
            Some("hs-111"),
            Some("Shadow Priest"),
        );
        // 2. Hybrid Warrior: warrior base hero.
        let hybrid_warrior = test_deck(
            "deck-hybrid-warrior",
            "Hybrid Warrior",
            2,
            7,
            vec![entry(6003, 2)],
            222,
            Some("hs-222"),
            Some("Hybrid Warrior"),
        );
        // 3. 乱斗模式套牌: unknown wild skin hero, inferred from warlock cards.
        let brawl = test_deck(
            "deck-brawl",
            "乱斗模式套牌",
            1,
            888_888,
            vec![entry(6004, 2)],
            333,
            None,
            None,
        );

        for deck in [&shadow_priest, &hybrid_warrior, &brawl] {
            storage.upsert_deck(deck).unwrap();
        }
        assert_eq!(storage.list_decks().unwrap().len(), 3);

        let repaired = repair_neutral_decks_in_storage(&storage, &db);
        assert_eq!(repaired.len(), 3);

        let expect = |id: &str, class: &str, original: &Deck| {
            let cur = storage.get_deck(id).unwrap().expect("deck must exist");
            assert_eq!(cur.hero_class, class, "deck {} class", id);
            let stored_sig = storage.deck_signature(id).unwrap().expect("signature exists");
            assert_eq!(
                stored_sig,
                compute_deck_signature(class, cur.format, &cur.cards)
            );
            assert_eq!(cur.updated_at, original.updated_at, "updated_at preserved");
            assert_eq!(cur.created_at, original.created_at, "created_at preserved");
            assert_eq!(cur.name, original.name, "name preserved");
            assert_eq!(cur.hsguru_deck_id, original.hsguru_deck_id);
            assert_eq!(cur.hsguru_archetype, original.hsguru_archetype);
            assert_eq!(cur.cards, original.cards);
            assert_eq!(cur.deck_code, original.deck_code);
        };
        expect("deck-shadow-priest", "PRIEST", &shadow_priest);
        expect("deck-hybrid-warrior", "WARRIOR", &hybrid_warrior);
        expect("deck-brawl", "WARLOCK", &brawl);

        // Idempotent: nothing left to repair.
        assert!(repair_neutral_decks_in_storage(&storage, &db).is_empty());
    }

    #[test]
    fn test_resolved_deck_detail_includes_grouped_sideboards_without_mixing_totals() {
        let mut db = empty_db();
        db.insert_card_for_test(card(1001, "MAIN_A", "MAGE", &[]));
        db.insert_card_for_test(card(1002, "MAIN_B", "MAGE", &[]));
        db.insert_card_for_test(card(2001, "SB_A", "MAGE", &[]));
        db.insert_card_for_test(card(2002, "SB_B", "MAGE", &[]));
        db.insert_card_for_test(card(3001, "ETC_080", "NEUTRAL", &[]));
        db.insert_card_for_test(card(3002, "TOY_330", "NEUTRAL", &[]));
        db.insert_card_for_test(card(4001, "MOD_A", "NEUTRAL", &[]));

        let cards = vec![
            DeckCardEntry { dbf_id: 1002, count: 2, sideboard_owner: None },
            DeckCardEntry { dbf_id: 1001, count: 1, sideboard_owner: None },
            DeckCardEntry { dbf_id: 1001, count: 1, sideboard_owner: None },
            DeckCardEntry { dbf_id: 3001, count: 1, sideboard_owner: None },
            DeckCardEntry { dbf_id: 3002, count: 1, sideboard_owner: None },
            DeckCardEntry { dbf_id: 2002, count: 1, sideboard_owner: Some(3001) },
            DeckCardEntry { dbf_id: 2001, count: 1, sideboard_owner: Some(3001) },
            DeckCardEntry { dbf_id: 4001, count: 1, sideboard_owner: Some(3002) },
            DeckCardEntry { dbf_id: 999_999, count: 1, sideboard_owner: None },
        ];
        let detail = build_resolved_deck_detail(
            Some("deck-1".to_string()),
            "测试法".to_string(),
            "MAGE".to_string(),
            637,
            2,
            "AAE_TEST".to_string(),
            cards,
            &db,
        );
        assert_eq!(detail.deck_id.as_deref(), Some("deck-1"));
        assert_eq!(detail.name, "测试法");
        assert_eq!(detail.hero_class, "MAGE");
        assert_eq!(detail.hero_dbf_id, 637);
        assert_eq!(detail.format, 2);
        assert!(detail.is_standard);
        assert_eq!(detail.deck_code, "AAE_TEST");

        // Mainboard only: 1001 aggregated to 2 copies, 1002 = 2, etc owner cards = 2, unknown = 1 -> 7
        assert_eq!(detail.total_cards, 7);
        assert_eq!(detail.resolved_cards.len(), 5);
        assert!(detail.resolved_cards.iter().any(|c| c.dbf_id == 999_999));
        let main_a = detail.resolved_cards.iter().find(|c| c.dbf_id == 1001).unwrap();
        assert_eq!(main_a.count, 2);
        assert_eq!(main_a.set, "TEST");
        // Sorted stable by cost then name.
        let costs: Vec<i32> = detail.resolved_cards.iter().map(|c| c.cost).collect();
        let mut sorted_costs = costs.clone();
        sorted_costs.sort();
        assert_eq!(costs, sorted_costs);

        // Sideboards grouped by owner, never mixed into main totals.
        assert_eq!(detail.sideboards.len(), 2);
        assert_eq!(detail.sideboards[0].owner_dbf_id, 3001);
        assert_eq!(detail.sideboards[0].owner_card_id, "ETC_080");
        assert_eq!(detail.sideboards[0].owner_name, "卡牌 3001");
        assert_eq!(detail.sideboards[0].cards.len(), 2);
        assert_eq!(detail.sideboards[0].cards.iter().map(|c| c.count).sum::<u32>(), 2);
        assert_eq!(detail.sideboards[1].owner_dbf_id, 3002);
        assert_eq!(detail.sideboards[1].cards[0].dbf_id, 4001);

        assert_eq!(detail.unknown_card_count, 1);
        // card_infos covers main + sideboard known cards (7 known dbf ids).
        assert_eq!(detail.card_infos.len(), 7);
        assert!(detail.card_infos.iter().any(|c| c.dbf_id == 4001));
    }

    #[test]
    fn test_deck_detail_from_raw_and_stored_preserves_sideboards_and_hero_class() {
        let mut db = empty_db();
        db.insert_card_for_test(card(1001, "MAIN_A", "MAGE", &[]));
        db.insert_card_for_test(card(90749, "ETC_080", "NEUTRAL", &[]));
        db.insert_card_for_test(card(2001, "SB_A", "MAGE", &[]));
        db.insert_card_for_test(card(637, "HERO_08", "MAGE", &[]));

        let code = encode_deck_string(&DecodedDeck {
            format: 2,
            heroes: vec![637],
            cards: vec![
                entry(1001, 2),
                entry(90749, 1),
                DeckCardEntry {
                    dbf_id: 2001,
                    count: 1,
                    sideboard_owner: Some(90749),
                },
            ],
        });
        let raw = format!("### 粘贴法\n# 职业：法师\n#\n{}", code);
        let detail = build_deck_detail_from_raw(&raw, &db).unwrap();
        assert_eq!(detail.deck_id, None);
        assert_eq!(detail.name, "粘贴法");
        assert_eq!(detail.hero_class, "MAGE");
        assert_eq!(detail.hero_dbf_id, 637);
        assert_eq!(detail.format, 2);
        assert_eq!(detail.deck_code, code);
        assert_eq!(detail.total_cards, 3);
        assert_eq!(detail.sideboards.len(), 1);
        assert_eq!(detail.sideboards[0].owner_dbf_id, 90749);
        assert_eq!(detail.sideboards[0].cards[0].dbf_id, 2001);
        // Sideboard cards are NOT in main resolved cards.
        assert!(!detail.resolved_cards.iter().any(|c| c.dbf_id == 2001));

        // Invalid code gives a clear Chinese error.
        let err = build_deck_detail_from_raw("not a deck code", &db).unwrap_err();
        assert!(err.contains("未检测到有效的炉石卡组代码"));

        // Stored deck path decodes hero + class from stored deck_code and cards.
        let stored = Deck {
            id: "deck-detail".to_string(),
            name: "已存法".to_string(),
            hero_class: "NEUTRAL".to_string(),
            format: 2,
            deck_code: code.clone(),
            cards: vec![
                entry(1001, 2),
                entry(90749, 1),
                DeckCardEntry {
                    dbf_id: 2001,
                    count: 1,
                    sideboard_owner: Some(90749),
                },
            ],
            created_at: 1,
            updated_at: 2,
            hsguru_deck_id: None,
            hsguru_archetype: None,
        };
        let stored_detail = build_deck_detail_from_stored(&stored, &db);
        assert_eq!(stored_detail.deck_id.as_deref(), Some("deck-detail"));
        assert_eq!(stored_detail.name, "已存法");
        assert_eq!(stored_detail.hero_class, "MAGE");
        assert_eq!(stored_detail.hero_dbf_id, 637);
        assert_eq!(stored_detail.deck_code, code);
        assert_eq!(stored_detail.total_cards, 3);
        assert_eq!(stored_detail.sideboards.len(), 1);
    }

    #[test]
    fn test_unknown_card_count_sums_copies() {
        let db = empty_db();
        let cards = vec![
            DeckCardEntry { dbf_id: 880_001, count: 2, sideboard_owner: None },
            DeckCardEntry { dbf_id: 880_002, count: 3, sideboard_owner: None },
        ];
        let detail = build_resolved_deck_detail(
            None,
            "未知测试".to_string(),
            "MAGE".to_string(),
            637,
            2,
            "AAE_TEST".to_string(),
            cards,
            &db,
        );
        assert_eq!(detail.total_cards, 5);
        assert_eq!(detail.unknown_card_count, 5);
        assert_eq!(detail.resolved_cards.len(), 2);
    }

    #[test]
    fn test_normalize_hero_class_handles_whitespace_and_neutral_variants() {
        assert_eq!(normalize_hero_class(" neutral "), None);
        assert_eq!(normalize_hero_class("\t\n"), None);
        assert_eq!(normalize_hero_class(""), None);
        assert_eq!(normalize_hero_class(" priest "), Some("PRIEST".to_string()));
        assert!(is_neutral_or_empty_class(" Neutral "));
        assert!(!is_neutral_or_empty_class("MAGE"));
    }

    #[test]
    fn test_repair_neutral_decks_skips_truly_neutral_decks() {
        let storage = Storage::open_in_memory().unwrap();
        let mut db = empty_db();
        db.insert_card_for_test(card(6100, "NEUTRAL_1", "NEUTRAL", &[]));
        let neutral = test_deck(
            "deck-neutral",
            "纯中立",
            2,
            999_999,
            vec![entry(6100, 2)],
            444,
            None,
            None,
        );
        storage.upsert_deck(&neutral).unwrap();
        assert!(repair_neutral_decks_in_storage(&storage, &db).is_empty());
        assert_eq!(
            storage.get_deck("deck-neutral").unwrap().unwrap().hero_class,
            "NEUTRAL"
        );
    }
}
