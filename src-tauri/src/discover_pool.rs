use crate::card_db::{is_standard_set, CardDb};
use crate::models::{CardInfo, DiscoverPoolPreview};
use once_cell::sync::Lazy;
use regex::Regex;

#[derive(Debug, Clone)]
struct PoolRule {
    rule_label: String,
    is_discover: bool,
    card_type: Option<&'static str>,       // "SPELL" | "MINION" | "WEAPON" | "LOCATION"
    include_neutral: bool,
    fixed_class: Option<&'static str>,     // overrides hero_class (e.g. Wand Thief -> MAGE)
    other_class_only: bool,                // excludes hero_class & neutral
    any_class: bool,                       // ignores class filter
    spell_school: Option<&'static str>,
    race: Option<&'static str>,
    mechanic: Option<&'static str>,
    exact_cost: Option<i32>,
    max_cost: Option<i32>,
    min_cost: Option<i32>,
    rarity: Option<&'static str>,
}

impl Default for PoolRule {
    fn default() -> Self {
        Self {
            rule_label: String::new(),
            is_discover: true,
            card_type: None,
            include_neutral: true,
            fixed_class: None,
            other_class_only: false,
            any_class: false,
            spell_school: None,
            race: None,
            mechanic: None,
            exact_cost: None,
            max_cost: None,
            min_cost: None,
            rarity: None,
        }
    }
}

/// Curated explicit rule table for verified Discover / random-generation cards.
///
/// Every entry here was checked against the local HearthstoneJSON cache. Do not
/// add guessed card IDs: non-Discover / non-random cards (for example Prince
/// Renathal `REV_018` / `CORE_REV_018`) must never be treated as Discover sources.
fn explicit_rule_for_card(card_id: &str) -> Option<PoolRule> {
    let base = card_id.strip_prefix("CORE_").unwrap_or(card_id);
    match card_id {
        // Wand Thief (SCH_350): Discover a Mage spell.
        "SCH_350" => Some(PoolRule {
            rule_label: "法师法术".into(),
            card_type: Some("SPELL"),
            include_neutral: false,
            fixed_class: Some("MAGE"),
            ..Default::default()
        }),
        // Primordial Glyph (UNG_941 / CORE_UNG_941), Infinitize the Maxitude
        // (ETC_206), Suspicious Alchemist (REV_000), Runed Orb (BAR_541),
        // Ghost Writer (ETC_088): Discover a spell from your class.
        "UNG_941" | "CORE_UNG_941" | "ETC_206" | "REV_000" | "BAR_541" | "ETC_088" => {
            Some(PoolRule {
                rule_label: "本职业法术".into(),
                card_type: Some("SPELL"),
                include_neutral: false,
                ..Default::default()
            })
        }
        // Scarab Keychain (TOY_006): Discover a 2-Cost card.
        "TOY_006" => Some(PoolRule {
            rule_label: "2费卡牌".into(),
            exact_cost: Some(2),
            include_neutral: true,
            ..Default::default()
        }),
        // Frost Strike (RLK_025): Discover a Frost Rune card (Death Knight spell).
        "RLK_025" => Some(PoolRule {
            rule_label: "冰霜法术".into(),
            card_type: Some("SPELL"),
            include_neutral: false,
            spell_school: Some("FROST"),
            ..Default::default()
        }),
        // Bronze Explorer (DRG_229): Discover a Dragon.
        "DRG_229" => Some(PoolRule {
            rule_label: "龙牌".into(),
            card_type: Some("MINION"),
            race: Some("DRAGON"),
            include_neutral: true,
            ..Default::default()
        }),
        // Stick Up (WW_411): Discover a Quickdraw card from another class.
        "WW_411" => Some(PoolRule {
            rule_label: "其他职业卡牌".into(),
            other_class_only: true,
            include_neutral: false,
            ..Default::default()
        }),
        _ if base == "UNG_941" => Some(PoolRule {
            rule_label: "本职业法术".into(),
            card_type: Some("SPELL"),
            include_neutral: false,
            ..Default::default()
        }),
        _ => None,
    }
}

static RE_ZH_EXACT_COST: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"法力值消耗为[（(](\d+)[)）]").unwrap());
static RE_ZH_MAX_COST: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"法力值消耗小于或等于[（(](\d+)[)）]").unwrap());
static RE_ZH_MIN_COST: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"法力值消耗大于或等于[（(](\d+)[)）]").unwrap());
static RE_EN_EXACT_COST: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\b(\d+)-cost\b").unwrap());
static RE_EN_MAX_COST: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)costs?\s*\(?(\d+)\)?\s*or\s*less").unwrap());

fn heuristic_rule_from_card(info: &CardInfo) -> Option<PoolRule> {
    let text = &info.text;
    let lower = text.to_lowercase();

    let is_discover = text.contains("发现")
        || lower.contains("discover")
        || info
            .referenced_tags
            .iter()
            .any(|t| t.eq_ignore_ascii_case("DISCOVER"));
    let is_random = !is_discover
        && (text.contains("随机获取")
            || text.contains("随机将一张")
            || text.contains("随机召唤")
            || lower.contains("get a random")
            || lower.contains("add a random"));

    if !is_discover && !is_random {
        return None;
    }

    // Deck / opponent / graveyard / hand discovers don't draw from the global card pool
    if text.contains("牌库")
        || text.contains("手牌")
        || text.contains("本局对战中死亡")
        || text.contains("乐队")
        || lower.contains("from your deck")
        || lower.contains("in your deck")
        || lower.contains("from your opponent")
        || lower.contains("that died")
        || lower.contains("from your band")
    {
        return None;
    }

    let mut rule = PoolRule {
        is_discover,
        ..Default::default()
    };
    let mut parts: Vec<String> = Vec::new();

    // Class override
    let class_pairs: &[(&str, &str, &'static str, &str)] = &[
        ("法师", "mage", "MAGE", "法师"),
        ("猎人", "hunter", "HUNTER", "猎人"),
        ("战士", "warrior", "WARRIOR", "战士"),
        ("德鲁伊", "druid", "DRUID", "德鲁伊"),
        ("圣骑士", "paladin", "PALADIN", "圣骑士"),
        ("牧师", "priest", "PRIEST", "牧师"),
        ("潜行者", "rogue", "ROGUE", "潜行者"),
        ("萨满", "shaman", "SHAMAN", "萨满"),
        ("术士", "warlock", "WARLOCK", "术士"),
        ("恶魔猎手", "demon hunter", "DEMONHUNTER", "恶魔猎手"),
        ("死亡骑士", "death knight", "DEATHKNIGHT", "死骑"),
    ];
    for &(zh, en, cls_id, short_zh) in class_pairs {
        if text.contains(&format!("{}法术", zh))
            || text.contains(&format!("{}随从", zh))
            || text.contains(&format!("{}牌", zh))
            || text.contains(&format!("{}奥秘", zh))
            || lower.contains(&format!("{} spell", en))
            || lower.contains(&format!("{} minion", en))
            || lower.contains(&format!("{} card", en))
        {
            rule.fixed_class = Some(cls_id);
            rule.include_neutral = false;
            parts.push(short_zh.to_string());
            break;
        }
    }

    if text.contains("另一职业") || text.contains("其他职业") || lower.contains("another class") {
        rule.other_class_only = true;
        rule.include_neutral = false;
        parts.push("其他职业".to_string());
    } else if text.contains("任意职业") || lower.contains("any class") {
        rule.any_class = true;
        parts.push("任意职业".to_string());
    }

    // Cost constraints
    if let Some(cap) = RE_ZH_MAX_COST
        .captures(text)
        .or_else(|| RE_EN_MAX_COST.captures(&lower))
    {
        if let Ok(c) = cap[1].parse::<i32>() {
            rule.max_cost = Some(c);
            parts.push(format!("≤{}费", c));
        }
    } else if let Some(cap) = RE_ZH_MIN_COST.captures(text) {
        if let Ok(c) = cap[1].parse::<i32>() {
            rule.min_cost = Some(c);
            parts.push(format!("≥{}费", c));
        }
    } else if let Some(cap) = RE_ZH_EXACT_COST
        .captures(text)
        .or_else(|| RE_EN_EXACT_COST.captures(&lower))
    {
        if let Ok(c) = cap[1].parse::<i32>() {
            rule.exact_cost = Some(c);
            parts.push(format!("{}费", c));
        }
    }

    // Spell school
    let schools: &[(&str, &str, &'static str)] = &[
        ("火焰", "fire", "FIRE"),
        ("冰霜", "frost", "FROST"),
        ("奥术", "arcane", "ARCANE"),
        ("自然", "nature", "NATURE"),
        ("神圣", "holy", "HOLY"),
        ("暗影", "shadow", "SHADOW"),
        ("邪能", "fel", "FEL"),
    ];
    for &(zh, en, id) in schools {
        if text.contains(zh) || lower.contains(en) {
            rule.spell_school = Some(id);
            rule.card_type = Some("SPELL");
            rule.include_neutral = false;
            parts.push(format!("{}法术", zh));
            break;
        }
    }

    // Secret
    if text.contains("奥秘") || lower.contains("secret") {
        rule.mechanic = Some("SECRET");
        rule.card_type = Some("SPELL");
        rule.include_neutral = false;
        parts.push("奥秘".to_string());
    }

    // Races / Tribes
    let races: &[(&str, &str, &'static str)] = &[
        ("元素", "elemental", "ELEMENTAL"),
        ("机械", "mech", "MECH"),
        ("亡灵", "undead", "UNDEAD"),
        ("野兽", "beast", "BEAST"),
        ("鱼人", "murloc", "MURLOC"),
        ("海盗", "pirate", "PIRATE"),
        ("恶魔", "demon", "DEMON"),
        ("纳迦", "naga", "NAGA"),
        ("图腾", "totem", "TOTEM"),
        ("德莱尼", "draenei", "DRAENEI"),
        ("龙牌", "dragon", "DRAGON"),
        ("一条龙", "a dragon", "DRAGON"),
    ];
    for &(zh, en, id) in races {
        if text.contains(zh) || lower.contains(en) {
            rule.race = Some(id);
            rule.card_type = Some("MINION");
            parts.push(zh.replace("一条", "").replace("牌", ""));
            break;
        }
    }

    // Mechanics
    if rule.mechanic.is_none() {
        let mechs: &[(&str, &str, &'static str)] = &[
            ("亡语", "deathrattle", "DEATHRATTLE"),
            ("战吼", "battlecry", "BATTLECRY"),
            ("嘲讽", "taunt", "TAUNT"),
            ("圣盾", "divine shield", "DIVINE_SHIELD"),
            ("突袭", "rush", "RUSH"),
            ("吸血", "lifesteal", "LIFESTEAL"),
            ("剧毒", "poisonous", "POISONOUS"),
            ("连击", "combo", "COMBO"),
        ];
        for &(zh, en, id) in mechs {
            if text.contains(&format!("{}随从", zh))
                || text.contains(&format!("具有{}", zh))
                || lower.contains(&format!("{} minion", en))
                || lower.contains(&format!("with {}", en))
            {
                rule.mechanic = Some(id);
                if rule.card_type.is_none() {
                    rule.card_type = Some("MINION");
                }
                parts.push(zh.to_string());
                break;
            }
        }
    }

    // Rarity
    if text.contains("传说") || lower.contains("legendary") {
        rule.rarity = Some("LEGENDARY");
        parts.push("传说".to_string());
    }

    // Card type if still unset
    if rule.card_type.is_none() {
        if text.contains("法术") || lower.contains("spell") {
            rule.card_type = Some("SPELL");
            rule.include_neutral = false;
            parts.push("法术".to_string());
        } else if text.contains("武器") || lower.contains("weapon") {
            rule.card_type = Some("WEAPON");
            rule.include_neutral = false;
            parts.push("武器".to_string());
        } else if text.contains("地标") || lower.contains("location") {
            rule.card_type = Some("LOCATION");
            parts.push("地标".to_string());
        } else if text.contains("随从") || lower.contains("minion") {
            rule.card_type = Some("MINION");
            parts.push("随从".to_string());
        }
    }

    // Must have at least one constraining filter so we don't dump the entire game database
    if parts.is_empty() {
        return None;
    }

    rule.rule_label = parts.join(" · ");
    Some(rule)
}

fn is_banned_from_discover(c: &CardInfo) -> bool {
    // Titans, Quests, Questlines, Sidequests cannot be Discovered or randomly generated
    for m in &c.mechanics {
        let up = m.to_uppercase();
        if matches!(
            up.as_str(),
            "TITAN" | "QUEST" | "QUESTLINE" | "SIDEQUEST"
        ) {
            return true;
        }
    }
    if matches!(c.card_type.as_str(), "HERO_POWER" | "ENCHANTMENT") {
        return true;
    }
    false
}

fn matches_class_rule(c: &CardInfo, hero_class: &str, rule: &PoolRule) -> bool {
    if rule.any_class {
        return true;
    }
    let card_cls = c.card_class.to_uppercase();
    let is_neutral = card_cls == "NEUTRAL" && c.classes.is_empty();

    if rule.other_class_only {
        if is_neutral {
            return false;
        }
        return !card_cls.eq_ignore_ascii_case(hero_class)
            && !c.classes.iter().any(|x| x.eq_ignore_ascii_case(hero_class));
    }

    let target_cls = rule.fixed_class.unwrap_or(hero_class);
    if is_neutral {
        return rule.include_neutral;
    }
    card_cls.eq_ignore_ascii_case(target_cls)
        || c.classes.iter().any(|x| x.eq_ignore_ascii_case(target_cls))
}

/// Query the Discover / random-generation candidate pool for `source_card_id` given `hero_class`
/// and authoritative card-pool format (`is_standard`).
pub fn query_discover_pool(
    source_card_id: &str,
    hero_class: &str,
    is_standard: bool,
    card_db: &CardDb,
) -> Option<DiscoverPoolPreview> {
    if source_card_id.is_empty() {
        return None;
    }
    let source_info = card_db.get_by_id(source_card_id);
    let rule = explicit_rule_for_card(source_card_id)
        .or_else(|| source_info.and_then(heuristic_rule_from_card))?;

    let eff_class = if hero_class.is_empty() || hero_class.eq_ignore_ascii_case("NEUTRAL") {
        source_info
            .map(|c| c.card_class.as_str())
            .filter(|c| !c.eq_ignore_ascii_case("NEUTRAL"))
            .unwrap_or("MAGE")
    } else {
        hero_class
    };

    let mut candidates: Vec<CardInfo> = card_db
        .iter_cards()
        .filter(|c| {
            if !c.collectible || c.card_id == source_card_id {
                return false;
            }
            if is_standard && !is_standard_set(&c.set) {
                return false;
            }
            if is_banned_from_discover(c) {
                return false;
            }
            if !matches_class_rule(c, eff_class, &rule) {
                return false;
            }
            if let Some(ct) = rule.card_type {
                if !c.card_type.eq_ignore_ascii_case(ct) {
                    return false;
                }
            }
            if let Some(ss) = rule.spell_school {
                if !c
                    .spell_school
                    .as_deref()
                    .map(|s| s.eq_ignore_ascii_case(ss))
                    .unwrap_or(false)
                {
                    return false;
                }
            }
            if let Some(rc) = rule.race {
                if !c
                    .races
                    .iter()
                    .any(|r| r.eq_ignore_ascii_case(rc) || r.eq_ignore_ascii_case("ALL"))
                {
                    return false;
                }
            }
            if let Some(mc) = rule.mechanic {
                if !c.mechanics.iter().any(|m| m.eq_ignore_ascii_case(mc)) {
                    return false;
                }
            }
            if let Some(ec) = rule.exact_cost {
                if c.cost != ec {
                    return false;
                }
            }
            if let Some(mc) = rule.max_cost {
                if c.cost > mc {
                    return false;
                }
            }
            if let Some(mc) = rule.min_cost {
                if c.cost < mc {
                    return false;
                }
            }
            if let Some(rr) = rule.rarity {
                if !c.rarity.eq_ignore_ascii_case(rr) {
                    return false;
                }
            }
            true
        })
        .cloned()
        .collect();

    if candidates.is_empty() {
        return None;
    }

    candidates.sort_by(|a, b| a.cost.cmp(&b.cost).then_with(|| a.name.cmp(&b.name)));
    let total_count = candidates.len();
    let picks = if rule.is_discover { 3.0 } else { 1.0 };
    let hit_rate_percent = ((picks / total_count as f64).min(1.0)) * 100.0;

    Some(DiscoverPoolPreview {
        source_card_id: source_card_id.to_string(),
        source_name: source_info
            .map(|c| c.name.clone())
            .unwrap_or_else(|| source_card_id.to_string()),
        rule_label: rule.rule_label,
        total_count,
        hit_rate_percent,
        is_discover: rule.is_discover,
        is_standard_pool: is_standard,
        candidates,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::game_state::GameState;
    use crate::parser::parse_power_line;
    use std::path::PathBuf;

    #[test]
    fn test_discover_pool_standard_wild_casual_and_titan_exclusion() {
        let db = CardDb::new(PathBuf::from("target/test_cache_disc"), "zhCN");

        // Wand Thief (SCH_350) discovers Mage spells even when played by a Rogue
        let std_pool = query_discover_pool("SCH_350", "ROGUE", true, &db).unwrap();
        assert!(std_pool.is_standard_pool);
        // EX1_295 (Ice Block, LEGACY) must NOT be in Standard pool
        assert!(!std_pool.candidates.iter().any(|c| c.card_id == "EX1_295"));
        // Fireball (CORE_CS2_029, CORE) MUST be in Standard pool
        assert!(std_pool.candidates.iter().any(|c| c.card_id == "CORE_CS2_029"));
        // Titan (TTN_075 Norgannon) must NEVER appear
        assert!(!std_pool.candidates.iter().any(|c| c.card_id == "TTN_075"));

        // Wild pool includes EX1_295 Ice Block
        let wild_pool = query_discover_pool("SCH_350", "ROGUE", false, &db).unwrap();
        assert!(!wild_pool.is_standard_pool);
        assert!(wild_pool.candidates.iter().any(|c| c.card_id == "EX1_295"));
        assert!(wild_pool.total_count > std_pool.total_count);

        // Hit rate formula: min(1, 3/N) * 100
        let expected_rate = ((3.0 / std_pool.total_count as f64).min(1.0)) * 100.0;
        assert!((std_pool.hit_rate_percent - expected_rate).abs() < 0.001);

        // Verify Casual + FT_STANDARD => standard card pool; Casual + FT_WILD => wild card pool
        let mut gs = GameState::default();
        for line in [
            "D 23:00:00.001 GameState.DebugPrintPower() - CREATE_GAME",
            "D 23:00:00.002 GameState.DebugPrintGame() - GameType=GT_CASUAL",
            "D 23:00:00.003 GameState.DebugPrintGame() - FormatType=FT_STANDARD",
        ] {
            if let Some(ev) = parse_power_line(line) {
                gs.apply_event(ev, &db, &[]);
            }
        }
        assert_eq!(gs.game_format, "CASUAL");
        assert!(gs.is_standard_card_pool(), "GT_CASUAL + FT_STANDARD must use Standard pool");

        for line in [
            "D 23:05:00.001 GameState.DebugPrintPower() - CREATE_GAME",
            "D 23:05:00.002 GameState.DebugPrintGame() - GameType=GT_CASUAL",
            "D 23:05:00.003 GameState.DebugPrintGame() - FormatType=FT_WILD",
        ] {
            if let Some(ev) = parse_power_line(line) {
                gs.apply_event(ev, &db, &[]);
            }
        }
        assert_eq!(gs.game_format, "CASUAL");
        assert!(!gs.is_standard_card_pool(), "GT_CASUAL + FT_WILD must use Wild pool");
    }

    #[test]
    fn test_prince_renathal_is_not_a_discover_source() {
        let mut db = CardDb::new(PathBuf::from("target/test_cache_disc_renathal"), "zhCN");
        for (dbf_id, card_id) in [(79767, "REV_018"), (111689, "CORE_REV_018")] {
            db.insert_card_for_test(crate::models::CardInfo {
                dbf_id,
                card_id: card_id.to_string(),
                name: "雷纳索尔王子".to_string(),
                cost: 3,
                card_class: "NEUTRAL".to_string(),
                rarity: "LEGENDARY".to_string(),
                card_type: "MINION".to_string(),
                text: "你的套牌容量和初始生命值为40。".to_string(),
                attack: Some(3),
                health: Some(4),
                set: "REVENDRETH".to_string(),
                mechanics: Vec::new(),
                collectible: true,
                spell_school: None,
                races: Vec::new(),
                classes: Vec::new(),
                referenced_tags: Vec::new(),
                ..Default::default()
            });
        }
        for card_id in ["REV_018", "CORE_REV_018"] {
            assert!(
                query_discover_pool(card_id, "MAGE", true, &db).is_none(),
                "{card_id} (Prince Renathal) must never produce a Discover pool"
            );
            assert!(query_discover_pool(card_id, "MAGE", false, &db).is_none());
        }
        // Sanity: the curated table no longer maps Renathal to legendary minions.
        assert!(explicit_rule_for_card("REV_018").is_none());
        assert!(explicit_rule_for_card("CORE_REV_018").is_none());
    }
}
