use super::legacy::strip_html;
use super::*;
use crate::models::{class_display_zh, CounterCardEntry};

pub const TESS_GREYMANE_REPLAY_CAP: u32 = 30;
pub const SHUDDERWOCK_REPLAY_CAP: u32 = 30;
pub const ROMMATH_REPLAY_CAP: u32 = 30;

pub fn is_tess_greymane_card(info: &CardInfo) -> bool {
    let id = info.card_id.to_ascii_uppercase();
    matches!(id.as_str(), "GIL_598" | "CORE_GIL_598")
        || (!is_cosmetic_or_hero(info) && info.name == "苔丝·格雷迈恩")
}

pub fn is_shudderwock_card(info: &CardInfo) -> bool {
    let id = info.card_id.to_ascii_uppercase();
    matches!(id.as_str(), "GIL_820" | "CORE_GIL_820")
        || (!is_cosmetic_or_hero(info)
            && (info.name == "沙德沃克" || info.name.eq_ignore_ascii_case("Shudderwock")))
}

pub fn is_rommath_card(info: &CardInfo) -> bool {
    let id = info.card_id.to_ascii_uppercase();
    id == "RLK_803"
        || (!is_cosmetic_or_hero(info)
            && (info.name == "大法师罗曼斯"
                || info.name.eq_ignore_ascii_case("Grand Magister Rommath")))
}

pub fn class_short_zh(class_id: &str) -> &'static str {
    match class_id.trim().to_ascii_uppercase().as_str() {
        "MAGE" => "法",
        "HUNTER" => "猎",
        "WARRIOR" => "战",
        "DRUID" => "德",
        "PALADIN" => "骑",
        "PRIEST" => "牧",
        "ROGUE" => "贼",
        "SHAMAN" => "萨",
        "WARLOCK" => "术",
        "DEMONHUNTER" => "恶",
        "DEATHKNIGHT" => "死",
        _ => "中",
    }
}

fn extract_non_neutral_classes(info: &CardInfo) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for raw in &info.classes {
        let cls = raw.trim().to_ascii_uppercase();
        if !cls.is_empty() && cls != "NEUTRAL" && !out.iter().any(|x| x == &cls) {
            out.push(cls);
        }
    }
    if out.is_empty() {
        let single = info.card_class.trim().to_ascii_uppercase();
        if !single.is_empty() && single != "NEUTRAL" {
            out.push(single);
        }
    }
    out
}

fn extract_card_classes_including_neutral(info: &CardInfo) -> (String, Vec<String>) {
    let mut classes: Vec<String> = Vec::new();
    for raw in &info.classes {
        let cls = raw.trim().to_ascii_uppercase();
        if !cls.is_empty() && !classes.iter().any(|x| x == &cls) {
            classes.push(cls);
        }
    }
    if classes.is_empty() {
        let single = info.card_class.trim().to_ascii_uppercase();
        if !single.is_empty() {
            classes.push(single);
        }
    }
    if classes.is_empty() {
        classes.push("NEUTRAL".to_string());
    }
    let single = info.card_class.trim().to_ascii_uppercase();
    let primary_class = if !single.is_empty() && single != "NEUTRAL" {
        single
    } else if let Some(non_neutral) = classes.iter().find(|c| c.as_str() != "NEUTRAL") {
        non_neutral.clone()
    } else {
        "NEUTRAL".to_string()
    };
    (primary_class, classes)
}

fn resolve_effective_type<'a>(entry: &'a PlayedCardHistoryEntry, info: &'a CardInfo) -> &'a str {
    let raw = entry.card_type.trim();
    if !raw.is_empty() && !raw.eq_ignore_ascii_case("INVALID") {
        raw
    } else {
        info.card_type.trim()
    }
}

fn push_pool_entry(
    by_card_id: &mut HashMap<String, CounterCardEntry>,
    raw_cid: &str,
    info: &CardInfo,
    primary_class: String,
    classes: Vec<String>,
) {
    let canonical_id = if info.card_id.is_empty() {
        raw_cid.to_string()
    } else {
        info.card_id.clone()
    };
    let entry = by_card_id
        .entry(canonical_id.clone())
        .or_insert_with(|| CounterCardEntry {
            card_id: canonical_id,
            name: if info.name.is_empty() {
                raw_cid.to_string()
            } else {
                info.name.clone()
            },
            cost: info.cost,
            card_class: primary_class,
            classes,
            text: strip_html(&info.text),
            count: 0,
        });
    entry.count += 1;
}

fn finalize_sorted_pool(by_card_id: HashMap<String, CounterCardEntry>) -> (Vec<CounterCardEntry>, u32) {
    let mut cards: Vec<CounterCardEntry> = by_card_id.into_values().collect();
    cards.sort_by(|a, b| {
        a.cost
            .cmp(&b.cost)
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.card_id.cmp(&b.card_id))
    });
    let total_cards: u32 = cards.iter().map(|c| c.count).sum();
    (cards, total_cards)
}

impl PlayerMechanicState {
    pub(super) fn observe_wild_card(&mut self, card_id: &str, info: Option<&CardInfo>) {
        let is_tess = info.map(is_tess_greymane_card).unwrap_or(false)
            || card_id.eq_ignore_ascii_case("GIL_598")
            || card_id.eq_ignore_ascii_case("CORE_GIL_598");
        if is_tess {
            self.mark_seen(SEEN_TESS);
        }

        let is_shudderwock = info.map(is_shudderwock_card).unwrap_or(false)
            || card_id.eq_ignore_ascii_case("GIL_820")
            || card_id.eq_ignore_ascii_case("CORE_GIL_820");
        if is_shudderwock {
            self.mark_seen(SEEN_SHUDDERWOCK);
        }

        let is_rommath = info.map(is_rommath_card).unwrap_or(false)
            || card_id.eq_ignore_ascii_case("RLK_803");
        if is_rommath {
            self.mark_seen(SEEN_ROMMATH);
        }
    }

    pub(super) fn record_card_played_wild(
        &mut self,
        entity_id: i32,
        card_id: &str,
        info: Option<&CardInfo>,
        card_type: &str,
        from_initial_deck: bool,
    ) {
        if card_id.is_empty() {
            return;
        }
        let raw_type = card_type.trim();
        let effective_type = if !raw_type.is_empty() && !raw_type.eq_ignore_ascii_case("INVALID") {
            raw_type
        } else {
            info.map(|i| i.card_type.trim()).unwrap_or("")
        };
        if effective_type.eq_ignore_ascii_case("HERO_POWER")
            || effective_type.eq_ignore_ascii_case("ENCHANTMENT")
        {
            return;
        }
        self.played_cards_history.push(PlayedCardHistoryEntry {
            entity_id,
            card_id: card_id.to_string(),
            card_type: effective_type.to_ascii_uppercase(),
            from_initial_deck,
        });
    }
}

pub(super) fn build_wild_counters(
    state: &PlayerMechanicState,
    ctx: &CounterContext<'_>,
    card_db: &CardDb,
    out: &mut Vec<MechanicCounter>,
) {
    build_tess_counter(state, ctx, card_db, out);
    build_shudderwock_counter(state, ctx, card_db, out);
    build_rommath_counter(state, ctx, card_db, out);
}

fn build_tess_counter(
    state: &PlayerMechanicState,
    ctx: &CounterContext<'_>,
    card_db: &CardDb,
    out: &mut Vec<MechanicCounter>,
) {
    let mut has_tess = state.has_seen(SEEN_TESS)
        || state.has_seen_card("GIL_598")
        || state.has_seen_card("CORE_GIL_598");
    scan_payoff_infos(state, ctx, card_db, |info| {
        if is_tess_greymane_card(info) {
            has_tess = true;
        }
    });
    if !has_tess {
        return;
    }

    let opening_class = ctx.player_class.trim().to_ascii_uppercase();
    let current_class = if ctx.current_hero_class.trim().is_empty() {
        opening_class.clone()
    } else {
        ctx.current_hero_class.trim().to_ascii_uppercase()
    };
    let current_is_neutral = current_class.is_empty() || current_class == "NEUTRAL";
    let transformed = !opening_class.is_empty()
        && opening_class != "NEUTRAL"
        && current_class != opening_class;

    let mut by_card_id: HashMap<String, CounterCardEntry> = HashMap::new();
    for played in &state.played_cards_history {
        let Some(info) = card_db.get_by_id(&played.card_id) else {
            continue;
        };
        let card_classes = extract_non_neutral_classes(info);
        if card_classes.is_empty() {
            // Pure neutral cards (including The Coin and neutral hero cards like Reno) are never replayed by Tess.
            continue;
        }
        if !current_is_neutral
            && card_classes
                .iter()
                .any(|c| c.eq_ignore_ascii_case(&current_class))
        {
            // Cards belonging to the hero's current class (including dual-class cards containing it) are excluded.
            continue;
        }

        let primary_class = {
            let single = info.card_class.trim().to_ascii_uppercase();
            if !single.is_empty() && single != "NEUTRAL" {
                single
            } else {
                card_classes[0].clone()
            }
        };
        push_pool_entry(&mut by_card_id, &played.card_id, info, primary_class, card_classes);
    }

    let (cards, total_cards) = finalize_sorted_pool(by_card_id);
    let cur_zh = class_display_zh(&current_class);
    let cap_suffix = if total_cards > TESS_GREYMANE_REPLAY_CAP {
        format!(" · 上限 {} 张", TESS_GREYMANE_REPLAY_CAP)
    } else {
        String::new()
    };
    let pool_subtitle = if transformed {
        format!("当前{}（已变身）· 共 {} 张{}", cur_zh, total_cards, cap_suffix)
    } else {
        format!("当前{} · 共 {} 张{}", cur_zh, total_cards, cap_suffix)
    };

    let mut details = Vec::new();
    if transformed {
        details.push(format!(
            "当前英雄职业：{}（开局 {}，已变身）",
            cur_zh,
            class_display_zh(&opening_class)
        ));
    } else {
        details.push(format!("当前英雄职业：{}", cur_zh));
    }
    if total_cards == 0 {
        details.push("尚未从手牌打出非当前职业的职业牌".to_string());
    } else if total_cards > TESS_GREYMANE_REPLAY_CAP {
        details.push(format!(
            "已累计 {} 张非当前职业牌（{} 种），苔丝单次战吼随机复读上限 {} 张",
            total_cards,
            cards.len(),
            TESS_GREYMANE_REPLAY_CAP
        ));
    } else {
        details.push(format!(
            "将复读 {} 张非当前职业牌（共 {} 种）",
            total_cards,
            cards.len()
        ));
    }
    details.push("随英雄变身实时重算；双击锁定可滚动查看全部牌池".to_string());

    let sub_text = if transformed {
        Some(format!("现{}", class_short_zh(&current_class)))
    } else {
        None
    };
    let tone = if transformed {
        "purple".to_string()
    } else if total_cards > 0 {
        "active".to_string()
    } else {
        "neutral".to_string()
    };

    out.push(MechanicCounter {
        id: "tess_greymane".to_string(),
        label: "苔丝".to_string(),
        value: format!("{}张", total_cards),
        sub_text,
        tone,
        details,
        cards,
        pool_title: Some("苔丝复读池".to_string()),
        pool_subtitle: Some(pool_subtitle),
    });
}

fn build_shudderwock_counter(
    state: &PlayerMechanicState,
    ctx: &CounterContext<'_>,
    card_db: &CardDb,
    out: &mut Vec<MechanicCounter>,
) {
    let mut has_shudderwock = state.has_seen(SEEN_SHUDDERWOCK)
        || state.has_seen_card("GIL_820")
        || state.has_seen_card("CORE_GIL_820");
    scan_payoff_infos(state, ctx, card_db, |info| {
        if is_shudderwock_card(info) {
            has_shudderwock = true;
        }
    });
    if !has_shudderwock {
        return;
    }

    let mut by_card_id: HashMap<String, CounterCardEntry> = HashMap::new();
    for played in &state.played_cards_history {
        let Some(info) = card_db.get_by_id(&played.card_id) else {
            continue;
        };
        if is_shudderwock_card(info) {
            continue;
        }
        let effective_type = resolve_effective_type(played, info);
        if effective_type.eq_ignore_ascii_case("SPELL")
            || effective_type.eq_ignore_ascii_case("HERO_POWER")
            || effective_type.eq_ignore_ascii_case("ENCHANTMENT")
            || !matches!(
                effective_type.to_ascii_uppercase().as_str(),
                "MINION" | "WEAPON" | "HERO"
            )
        {
            continue;
        }
        if !info
            .mechanics
            .iter()
            .any(|m| m.eq_ignore_ascii_case("BATTLECRY"))
        {
            continue;
        }

        let (primary_class, classes) = extract_card_classes_including_neutral(info);
        push_pool_entry(&mut by_card_id, &played.card_id, info, primary_class, classes);
    }

    let (cards, total_cards) = finalize_sorted_pool(by_card_id);
    let cap_suffix = if total_cards > SHUDDERWOCK_REPLAY_CAP {
        format!(" · 上限 {} 次", SHUDDERWOCK_REPLAY_CAP)
    } else {
        String::new()
    };
    let pool_subtitle = format!("共 {} 次 · {} 种{}", total_cards, cards.len(), cap_suffix);

    let mut details = Vec::new();
    if total_cards == 0 {
        details.push("尚未从手牌打出其他战吼卡牌（含随从/武器/英雄牌）".to_string());
    } else if total_cards > SHUDDERWOCK_REPLAY_CAP {
        details.push(format!(
            "已累计 {} 次战吼（{} 种），沙德沃克单次战吼随机复读 · 上限 {} 次",
            total_cards,
            cards.len(),
            SHUDDERWOCK_REPLAY_CAP
        ));
    } else {
        details.push(format!(
            "将复读 {} 次战吼（共 {} 种）",
            total_cards,
            cards.len()
        ));
    }
    details.push("含中立与跨职业战吼，不含沙德沃克自身；双击锁定可滚动查看全部牌池".to_string());

    let tone = if total_cards > 0 {
        "active".to_string()
    } else {
        "neutral".to_string()
    };

    out.push(MechanicCounter {
        id: "shudderwock".to_string(),
        label: "沙德沃克".to_string(),
        value: format!("{}张", total_cards),
        sub_text: None,
        tone,
        details,
        cards,
        pool_title: Some("沙德沃克战吼池".to_string()),
        pool_subtitle: Some(pool_subtitle),
    });
}

fn build_rommath_counter(
    state: &PlayerMechanicState,
    ctx: &CounterContext<'_>,
    card_db: &CardDb,
    out: &mut Vec<MechanicCounter>,
) {
    let mut has_rommath = state.has_seen(SEEN_ROMMATH) || state.has_seen_card("RLK_803");
    scan_payoff_infos(state, ctx, card_db, |info| {
        if is_rommath_card(info) {
            has_rommath = true;
        }
    });
    if !has_rommath {
        return;
    }

    let mut by_card_id: HashMap<String, CounterCardEntry> = HashMap::new();
    for played in &state.played_cards_history {
        if played.from_initial_deck {
            continue;
        }
        let Some(info) = card_db.get_by_id(&played.card_id) else {
            continue;
        };
        let effective_type = resolve_effective_type(played, info);
        if !effective_type.eq_ignore_ascii_case("SPELL") {
            continue;
        }

        let (primary_class, classes) = extract_card_classes_including_neutral(info);
        push_pool_entry(&mut by_card_id, &played.card_id, info, primary_class, classes);
    }

    let (cards, total_cards) = finalize_sorted_pool(by_card_id);
    let cap_suffix = if total_cards > ROMMATH_REPLAY_CAP {
        format!(" · 上限 {} 个", ROMMATH_REPLAY_CAP)
    } else {
        String::new()
    };
    let pool_subtitle = format!("套外法术 · 共 {} 个 · {} 种{}", total_cards, cards.len(), cap_suffix);

    let mut details = Vec::new();
    if total_cards == 0 {
        details.push("尚未从手牌施放套牌之外的法术".to_string());
    } else if total_cards > ROMMATH_REPLAY_CAP {
        details.push(format!(
            "已累计 {} 个套外法术（{} 种），罗曼斯单次战吼随机复读 · 上限 {} 个",
            total_cards,
            cards.len(),
            ROMMATH_REPLAY_CAP
        ));
    } else {
        details.push(format!(
            "将复读 {} 个套外法术（共 {} 种）",
            total_cards,
            cards.len()
        ));
    }
    details.push("含幸运币与衍生/发现法术，不含初始套牌法术；双击锁定可滚动查看全部牌池".to_string());

    let tone = if total_cards > 0 {
        "active".to_string()
    } else {
        "neutral".to_string()
    };

    out.push(MechanicCounter {
        id: "rommath".to_string(),
        label: "罗曼斯".to_string(),
        value: format!("{}张", total_cards),
        sub_text: None,
        tone,
        details,
        cards,
        pool_title: Some("罗曼斯法术池".to_string()),
        pool_subtitle: Some(pool_subtitle),
    });
}
