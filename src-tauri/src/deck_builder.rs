//! Deck Builder rules: validation (mirrors `src/lib/deckBuilder.ts`), encoding,
//! saving with in-game protection, and builder metadata.
use crate::card_browser::{card_concrete_classes, is_wild_legal_set, EXCLUDED_SETS};
use crate::card_db::{is_standard_set, CardDb, STANDARD_SETS};
use crate::deck_code::{encode_deck_string, DecodedDeck};
use crate::game_state::GameState;
use crate::models::{
    class_display_zh, BuiltDeck, BuilderClassInfo, CardInfo, Deck, DeckBuilderMeta, DeckCardEntry,
    FabledPackage, RuneCost, ZilliaxModule,
};
use crate::storage::Storage;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

pub const DEFAULT_DECK_SIZE: u32 = 30;
pub const RENATHAL_DECK_SIZE: u32 = 40;
pub const ETC_CARD_ID: &str = "ETC_080";
pub const ETC_DBF_ID: u32 = 90749;
pub const ZILLIAX_CARD_ID: &str = "TOY_330";
pub const ZILLIAX_DBF_ID: u32 = 102983;
pub const BEATRIX_CARD_ID: &str = "JAIL_397";
pub const BEATRIX_DBF_ID: u32 = 126621;
pub const RENATHAL_CARD_IDS: &[&str] = &["REV_018", "CORE_REV_018"];
pub const RENATHAL_DBF_IDS: &[u32] = &[79767, 111689];
pub const ETC_SIDEBOARD_SIZE: u32 = 3;
pub const ZILLIAX_MODULE_COUNT: u32 = 2;
pub const BEATRIX_SIDEBOARD_SIZE: u32 = 1;

/// Authoritative Fabled (奇闻) package definitions (verified against HearthstoneJSON zhCN
/// and real meta deck codes: main + companions are all written into the mainboard, count=1).
/// Rafaam (`TIME_005`) is the special 10-card package that raises deck capacity to 40.
#[derive(Debug, Clone, Copy)]
pub struct FabledPackageDef {
    pub main: &'static str,
    pub companions: &'static [&'static str],
    pub deck_size_override: Option<u32>,
}

pub const FABLED_PACKAGE_DEFS: &[FabledPackageDef] = &[
    FabledPackageDef {
        main: "TIME_005",
        companions: &[
            "TIME_005t1",
            "TIME_005t2",
            "TIME_005t3",
            "TIME_005t4",
            "TIME_005t5",
            "TIME_005t6",
            "TIME_005t7",
            "TIME_005t8",
            "TIME_005t9",
        ],
        deck_size_override: Some(RENATHAL_DECK_SIZE),
    },
    FabledPackageDef { main: "TIME_009", companions: &["TIME_009t1", "TIME_009t2"], deck_size_override: None },
    FabledPackageDef { main: "TIME_020", companions: &["TIME_020t1", "TIME_020t2"], deck_size_override: None },
    FabledPackageDef { main: "TIME_209", companions: &["TIME_209t", "TIME_209t2"], deck_size_override: None },
    FabledPackageDef { main: "TIME_211", companions: &["TIME_211t1", "TIME_211t2"], deck_size_override: None },
    FabledPackageDef { main: "TIME_609", companions: &["TIME_609t1", "TIME_609t2"], deck_size_override: None },
    FabledPackageDef { main: "TIME_619", companions: &["TIME_619t", "TIME_619t2"], deck_size_override: None },
    FabledPackageDef { main: "TIME_850", companions: &["TIME_850t", "TIME_850t1"], deck_size_override: None },
    FabledPackageDef { main: "TIME_852", companions: &["TIME_852t1", "TIME_852t3"], deck_size_override: None },
    FabledPackageDef { main: "TIME_875", companions: &["TIME_875t", "TIME_875t1"], deck_size_override: None },
    FabledPackageDef { main: "TIME_890", companions: &["TIME_890t", "TIME_890t2"], deck_size_override: None },
];

fn find_card_by_id_ci<'a>(card_db: &'a CardDb, card_id: &str) -> Option<&'a CardInfo> {
    card_db.get_by_id(card_id).or_else(|| {
        card_db
            .iter_cards()
            .find(|c| c.card_id.eq_ignore_ascii_case(card_id))
    })
}

/// Resolve complete Fabled packages from the loaded CardDb (skips packages whose main or
/// any companion is absent, e.g. the offline seed only carries representative packages).
pub fn resolve_fabled_packages(card_db: &CardDb) -> Vec<FabledPackage> {
    let mut packages = Vec::new();
    for def in FABLED_PACKAGE_DEFS {
        let Some(main_info) = find_card_by_id_ci(card_db, def.main) else {
            continue;
        };
        let mut companions = Vec::with_capacity(def.companions.len());
        let mut complete = true;
        for cid in def.companions {
            match find_card_by_id_ci(card_db, cid) {
                Some(info) => companions.push(info.clone()),
                None => {
                    complete = false;
                    break;
                }
            }
        }
        if !complete {
            continue;
        }
        packages.push(FabledPackage {
            main_dbf_id: main_info.dbf_id,
            main_card_id: main_info.card_id.clone(),
            main_name: main_info.name.clone(),
            companions,
            deck_size_override: def.deck_size_override,
        });
    }
    packages
}

/// The 11 constructed classes in a stable display order.
pub const CONSTRUCTED_CLASSES: &[&str] = &[
    "WARRIOR",
    "SHAMAN",
    "ROGUE",
    "PALADIN",
    "HUNTER",
    "DRUID",
    "WARLOCK",
    "MAGE",
    "PRIEST",
    "DEMONHUNTER",
    "DEATHKNIGHT",
];

/// Official default base hero dbfId for each class (HERO_01..HERO_11).
/// Verified against HearthstoneJSON zhCN cache and `models::hero_dbf_to_class`.
pub fn class_to_default_hero_dbf(class: &str) -> Option<u32> {
    match class.trim().to_uppercase().as_str() {
        "WARRIOR" => Some(7),
        "SHAMAN" => Some(1066),
        "ROGUE" => Some(930),
        "PALADIN" => Some(671),
        "HUNTER" => Some(31),
        "DRUID" => Some(274),
        "WARLOCK" => Some(893),
        "MAGE" => Some(637),
        "PRIEST" => Some(813),
        "DEMONHUNTER" => Some(56550),
        "DEATHKNIGHT" => Some(78065),
        _ => None,
    }
}

pub fn is_etc_card_id(card_id: &str) -> bool {
    let up = card_id.trim().to_uppercase();
    up == ETC_CARD_ID || up.ends_with("_ETC_080")
}

pub fn is_zilliax_card_id(card_id: &str) -> bool {
    let up = card_id.trim().to_uppercase();
    up == ZILLIAX_CARD_ID || up.ends_with("_TOY_330")
}

pub fn is_beatrix_card_id(card_id: &str) -> bool {
    card_id.trim().eq_ignore_ascii_case(BEATRIX_CARD_ID)
}

pub fn is_beatrix_info(info: &CardInfo) -> bool {
    info.dbf_id == BEATRIX_DBF_ID
        || is_beatrix_card_id(&info.card_id)
        || (info.card_type.trim().eq_ignore_ascii_case("MINION")
            && info.name.trim() == "指挥官碧阿崔克丝")
}

pub fn is_renathal_card_id(card_id: &str) -> bool {
    let up = card_id.trim().to_uppercase();
    RENATHAL_CARD_IDS.iter().any(|id| id.eq_ignore_ascii_case(&up))
}

/// Real Zilliax Deluxe 3000 modules: `TOY_330t*` MINION tokens with cost/attack/health > 0.
/// The zero-stat TOY_330t5..t12 "constructed" placeholders and enchantments are excluded.
pub fn is_zilliax_module(info: &CardInfo) -> bool {
    info.card_type.trim().eq_ignore_ascii_case("MINION")
        && info.card_id.starts_with("TOY_330t")
        && info.cost > 0
        && info.attack.unwrap_or(0) > 0
        && info.health.unwrap_or(0) > 0
}

pub fn is_sideboard_owner_card(info: &CardInfo) -> bool {
    is_etc_card_id(&info.card_id) || is_zilliax_card_id(&info.card_id) || is_beatrix_info(info)
}

fn is_default_hero_portrait(info: &CardInfo) -> bool {
    info.card_type.trim().eq_ignore_ascii_case("HERO")
        && info.card_id.starts_with("HERO_")
        && info.cost == 0
        && info.text.trim().is_empty()
}

pub fn card_matches_class(info: &CardInfo, hero_class: &str) -> bool {
    let hero = hero_class.trim().to_uppercase();
    if hero.is_empty() || hero == "NEUTRAL" {
        return false;
    }
    let concrete = card_concrete_classes(info);
    concrete.is_empty() || concrete.iter().any(|c| c == &hero)
}

pub fn is_set_legal_for_format(set: &str, format: u32) -> bool {
    match format {
        2 => is_standard_set(set),
        1 => is_wild_legal_set(set),
        _ => false,
    }
}

/// Deterministic reprint grouping key shared with `src/lib/deckBuilder.ts`.
/// Covers case-insensitive `CORE_` reprint prefixes and `_20xx` year-suffixed core IDs
/// (e.g. `CORE_EDR_004_2026` -> `EDR_004`), while keeping the card name in the key so
/// ID collisions between distinct cards (`CORE_EDR_001` vs `EDR_001`) are never merged.
/// Unrelated-ID reprints (e.g. `WON_*`) intentionally stay separate (no name-only merging).
pub fn canonical_card_key(card_id: &str, card_name: &str) -> String {
    let mut id = card_id.trim().to_uppercase();
    if id.starts_with("DBF_") {
        return id;
    }
    if let Some(idx) = id.rfind('_') {
        let suffix = &id[idx + 1..];
        if suffix.len() == 4
            && suffix.chars().all(|c| c.is_ascii_digit())
            && suffix.starts_with("20")
        {
            id.truncate(idx);
        }
    }
    while let Some(rest) = id.strip_prefix("CORE_") {
        id = rest.to_string();
    }
    format!("{}|{}", id, card_name.trim())
}

#[derive(Debug, Default)]
struct CombinedCopyQuota {
    total: u32,
    max_entry: u32,
    legendary: bool,
    dbf_id: u32,
    name: String,
}

fn record_combined_copy(
    combined: &mut BTreeMap<String, CombinedCopyQuota>,
    card_db: &CardDb,
    dbf_id: u32,
    count: u32,
) {
    let info = card_db.get_by_dbf(dbf_id);
    let key = match info {
        Some(info) => canonical_card_key(&info.card_id, &info.name),
        None => format!("DBF_{}", dbf_id).to_uppercase(),
    };
    let quota = combined.entry(key).or_insert_with(|| CombinedCopyQuota {
        total: 0,
        max_entry: 0,
        legendary: false,
        dbf_id,
        name: info
            .map(|i| i.name.clone())
            .unwrap_or_else(|| format!("卡牌 #{}", dbf_id)),
    });
    quota.total += count;
    quota.max_entry = quota.max_entry.max(count);
    if info.is_some_and(|i| i.rarity.trim().eq_ignore_ascii_case("LEGENDARY")) {
        quota.legendary = true;
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BuilderIssue {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dbf_id: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_dbf_id: Option<u32>,
}

impl BuilderIssue {
    fn new(code: &str, message: String, dbf_id: Option<u32>, owner_dbf_id: Option<u32>) -> Self {
        Self {
            code: code.to_string(),
            message,
            dbf_id,
            owner_dbf_id,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ValidatedBuiltDeck {
    pub hero_class: String,
    pub hero_dbf_id: u32,
    pub format: u32,
    pub cards: Vec<DeckCardEntry>,
    pub total_cards: u32,
    pub has_renathal: bool,
    pub runes: RuneCost,
    pub issues: Vec<BuilderIssue>,
}

impl ValidatedBuiltDeck {
    pub fn is_valid(&self) -> bool {
        self.issues.is_empty()
    }

    pub fn error_summary(&self) -> String {
        let messages: Vec<String> = self.issues.iter().map(|i| i.message.clone()).collect();
        format!("套牌校验未通过：{}", messages.join("；"))
    }

    pub fn require_valid(&self) -> Result<(), String> {
        if self.is_valid() {
            Ok(())
        } else {
            Err(self.error_summary())
        }
    }
}

fn display_name(card_db: &CardDb, dbf_id: u32) -> String {
    card_db
        .get_by_dbf(dbf_id)
        .map(|c| c.name.clone())
        .unwrap_or_else(|| format!("卡牌 #{}", dbf_id))
}

fn card_type_allowed(info: &CardInfo) -> bool {
    matches!(
        info.card_type.trim().to_uppercase().as_str(),
        "MINION" | "SPELL" | "WEAPON" | "LOCATION" | "HERO"
    )
}

/// Validate a built deck against the authoritative card database.
/// Rules are kept in sync with `validateBuilderDeck` in `src/lib/deckBuilder.ts`.
pub fn validate_built_deck(
    card_db: &CardDb,
    hero_class: &str,
    format: u32,
    cards: &[DeckCardEntry],
) -> ValidatedBuiltDeck {
    let hero_class = hero_class.trim().to_uppercase();
    let mut issues: Vec<BuilderIssue> = Vec::new();
    let hero_dbf_id = class_to_default_hero_dbf(&hero_class).unwrap_or(0);
    if hero_dbf_id == 0 {
        issues.push(BuilderIssue::new(
            "class_invalid",
            format!("不支持的职业：{}", hero_class),
            None,
            None,
        ));
    }
    if format != 1 && format != 2 {
        issues.push(BuilderIssue::new(
            "format_invalid",
            format!("不支持的模式：{}（仅支持标准 / 狂野模式）", format),
            None,
            None,
        ));
    }

    let mut main_counts: BTreeMap<u32, u32> = BTreeMap::new();
    let mut sb_counts: BTreeMap<u32, BTreeMap<u32, u32>> = BTreeMap::new();
    for entry in cards {
        if entry.count == 0 {
            continue;
        }
        match entry.sideboard_owner {
            Some(owner) => {
                *sb_counts
                    .entry(owner)
                    .or_default()
                    .entry(entry.dbf_id)
                    .or_insert(0) += entry.count;
            }
            None => {
                *main_counts.entry(entry.dbf_id).or_insert(0) += entry.count;
            }
        }
    }

    let fabled_packages = resolve_fabled_packages(card_db);
    let mut fabled_main_by_dbf: BTreeMap<u32, &FabledPackage> = BTreeMap::new();
    let mut fabled_companion_owner: BTreeMap<u32, &FabledPackage> = BTreeMap::new();
    for pkg in &fabled_packages {
        fabled_main_by_dbf.insert(pkg.main_dbf_id, pkg);
        for companion in &pkg.companions {
            fabled_companion_owner.insert(companion.dbf_id, pkg);
        }
    }
    let selected_fabled: Vec<&FabledPackage> = main_counts
        .keys()
        .filter_map(|dbf_id| fabled_main_by_dbf.get(dbf_id).copied())
        .collect();
    if selected_fabled.len() > 1 {
        let names: Vec<&str> = selected_fabled.iter().map(|p| p.main_name.as_str()).collect();
        issues.push(BuilderIssue::new(
            "fabled_multiple_mains",
            format!(
                "每套牌最多只能携带 1 张奇闻主卡（当前选择了 {} 张：{}）",
                selected_fabled.len(),
                names.join("、")
            ),
            None,
            None,
        ));
    }

    let etc_owner_dbfs: BTreeSet<u32> = sb_counts
        .keys()
        .copied()
        .filter(|owner| {
            *owner == ETC_DBF_ID
                || card_db
                    .get_by_dbf(*owner)
                    .is_some_and(|info| is_etc_card_id(&info.card_id))
        })
        .collect();
    let mut combined_quotas: BTreeMap<String, CombinedCopyQuota> = BTreeMap::new();
    for (&dbf_id, &count) in &main_counts {
        record_combined_copy(&mut combined_quotas, card_db, dbf_id, count);
    }
    for (&owner, group) in &sb_counts {
        if !etc_owner_dbfs.contains(&owner) {
            continue;
        }
        for (&dbf_id, &count) in group {
            record_combined_copy(&mut combined_quotas, card_db, dbf_id, count);
        }
    }

    let mut has_renathal = false;
    let mut etc_owner_main: Option<u32> = None;
    let mut zilliax_owner_main: Option<u32> = None;
    let mut beatrix_owner_main: Option<u32> = None;
    let mut main_canonical_keys: BTreeSet<String> = BTreeSet::new();
    let mut main_infos: Vec<&CardInfo> = Vec::new();

    for (&dbf_id, &count) in &main_counts {
        let info = card_db.get_by_dbf(dbf_id);
        let is_renathal = RENATHAL_DBF_IDS.contains(&dbf_id)
            || info.is_some_and(|i| is_renathal_card_id(&i.card_id));
        if is_renathal {
            has_renathal = true;
        }
        if dbf_id == ETC_DBF_ID || info.is_some_and(|i| is_etc_card_id(&i.card_id)) {
            etc_owner_main = Some(dbf_id);
        }
        if dbf_id == ZILLIAX_DBF_ID || info.is_some_and(|i| is_zilliax_card_id(&i.card_id)) {
            zilliax_owner_main = Some(dbf_id);
        }
        if dbf_id == BEATRIX_DBF_ID || info.is_some_and(is_beatrix_info) {
            beatrix_owner_main = Some(dbf_id);
        }
        let main_key = match info {
            Some(i) => canonical_card_key(&i.card_id, &i.name),
            None => format!("DBF_{}", dbf_id).to_uppercase(),
        };
        main_canonical_keys.insert(main_key);
        let Some(info) = info else {
            issues.push(BuilderIssue::new(
                "card_missing",
                format!("未识别的卡牌 #{}", dbf_id),
                Some(dbf_id),
                None,
            ));
            continue;
        };
        if is_zilliax_module(info) {
            issues.push(BuilderIssue::new(
                "module_in_main",
                format!("奇利亚斯模块「{}」不能直接加入主牌库", info.name),
                Some(dbf_id),
                None,
            ));
            continue;
        }
        if is_default_hero_portrait(info) {
            issues.push(BuilderIssue::new(
                "default_hero_card",
                format!("默认英雄头像「{}」不能加入套牌", info.name),
                Some(dbf_id),
                None,
            ));
            continue;
        }
        let companion_owner = fabled_companion_owner.get(&dbf_id).copied();
        if let Some(owner) = companion_owner {
            if !main_counts.contains_key(&owner.main_dbf_id) {
                issues.push(BuilderIssue::new(
                    "fabled_orphan_companion",
                    format!(
                        "奇闻配套牌「{}」缺少对应的奇闻主卡「{}」",
                        info.name, owner.main_name
                    ),
                    Some(dbf_id),
                    None,
                ));
                continue;
            }
        }
        let is_valid_companion = companion_owner.is_some();
        if !info.collectible && !is_valid_companion {
            issues.push(BuilderIssue::new(
                "card_not_collectible",
                format!("「{}」不是可收藏卡牌", info.name),
                Some(dbf_id),
                None,
            ));
        }
        if !card_type_allowed(info) {
            issues.push(BuilderIssue::new(
                "card_type_invalid",
                format!("「{}」不是可加入套牌的卡牌类型", info.name),
                Some(dbf_id),
                None,
            ));
        }
        if !card_matches_class(info, &hero_class) {
            issues.push(BuilderIssue::new(
                "card_class_illegal",
                format!("「{}」不属于当前职业", info.name),
                Some(dbf_id),
                None,
            ));
        }
        if !is_set_legal_for_format(&info.set, format) {
            let mode = if format == 2 { "标准" } else { "狂野" };
            issues.push(BuilderIssue::new(
                "card_set_illegal",
                format!("「{}」不属于{}模式", info.name, mode),
                Some(dbf_id),
                None,
            ));
        }
        if is_valid_companion {
            if count != 1 {
                issues.push(BuilderIssue::new(
                    "fabled_companion_count",
                    format!("奇闻配套牌「{}」只能携带 1 张", info.name),
                    Some(dbf_id),
                    None,
                ));
            }
        } else {
            let limit = if info.rarity.trim().eq_ignore_ascii_case("LEGENDARY") {
                1
            } else {
                2
            };
            if count > limit {
                issues.push(BuilderIssue::new(
                    "card_copy_limit",
                    format!(
                        "「{}」超过张数上限（{}最多 {} 张）",
                        info.name,
                        if limit == 1 { "传说卡" } else { "非传说卡" },
                        limit
                    ),
                    Some(dbf_id),
                    None,
                ));
            }
        }
        main_infos.push(info);
    }

    for quota in combined_quotas.values() {
        let limit = if quota.legendary { 1 } else { 2 };
        if quota.total > limit && quota.total > quota.max_entry {
            issues.push(BuilderIssue::new(
                "card_copy_limit_combined",
                format!(
                    "「{}」主牌与乐队备牌合计超过张数上限（最多 {} 张，当前合计 {} 张）",
                    quota.name, limit, quota.total
                ),
                Some(quota.dbf_id),
                None,
            ));
        }
    }

    let mut target = if has_renathal {
        RENATHAL_DECK_SIZE
    } else {
        DEFAULT_DECK_SIZE
    };
    for pkg in &selected_fabled {
        if let Some(override_size) = pkg.deck_size_override {
            target = target.max(override_size);
        }
    }
    for pkg in &selected_fabled {
        let missing: Vec<String> = pkg
            .companions
            .iter()
            .filter(|comp| main_counts.get(&comp.dbf_id).copied().unwrap_or(0) == 0)
            .map(|comp| comp.name.clone())
            .collect();
        if !missing.is_empty() {
            issues.push(BuilderIssue::new(
                "fabled_package_incomplete",
                format!(
                    "奇闻组合不完整：「{}」缺少配套牌：{}（共需 {} 张）",
                    pkg.main_name,
                    missing.join("、"),
                    pkg.companions.len() + 1
                ),
                Some(pkg.main_dbf_id),
                None,
            ));
        }
    }
    let main_total: u32 = main_counts.values().sum();
    if main_total < target {
        issues.push(BuilderIssue::new(
            "deck_size_under",
            format!("主牌库不足：当前 {} / {} 张", main_total, target),
            None,
            None,
        ));
    } else if main_total > target {
        let message = if has_renathal {
            format!("主牌库超出：当前 {} / {} 张", main_total, target)
        } else if let Some(over_pkg) = selected_fabled
            .iter()
            .find(|pkg| pkg.deck_size_override.is_some())
        {
            format!(
                "主牌库超出：当前 {} / {} 张（{} 奇闻组合要求 {} 张）",
                main_total, target, over_pkg.main_name, target
            )
        } else {
            format!(
                "主牌库超出：当前 {} / 30 张（雷纳索尔已移除，请删减至 30 张）",
                main_total
            )
        };
        issues.push(BuilderIssue::new("deck_size_over", message, None, None));
    }

    let mut etc_sideboard_infos: Vec<&CardInfo> = Vec::new();
    for (&owner_dbf, group) in &sb_counts {
        let owner_info = card_db.get_by_dbf(owner_dbf);
        let owner_in_main = main_counts.contains_key(&owner_dbf);
        let owner_name = display_name(card_db, owner_dbf);
        let owner_is_etc =
            owner_dbf == ETC_DBF_ID || owner_info.is_some_and(|i| is_etc_card_id(&i.card_id));
        let owner_is_zilliax = owner_dbf == ZILLIAX_DBF_ID
            || owner_info.is_some_and(|i| is_zilliax_card_id(&i.card_id));
        let owner_is_beatrix =
            owner_dbf == BEATRIX_DBF_ID || owner_info.is_some_and(is_beatrix_info);
        if !owner_in_main {
            issues.push(BuilderIssue::new(
                "orphan_sideboard",
                format!("存在孤儿备牌：拥有者「{}」不在主牌库中", owner_name),
                None,
                Some(owner_dbf),
            ));
            continue;
        }
        if !owner_is_etc && !owner_is_zilliax && !owner_is_beatrix {
            issues.push(BuilderIssue::new(
                "unsupported_sideboard_owner",
                format!("不支持的备牌拥有者：「{}」", owner_name),
                None,
                Some(owner_dbf),
            ));
            continue;
        }
        let group_total: u32 = group.values().sum();
        if owner_is_etc {
            if group_total != ETC_SIDEBOARD_SIZE {
                issues.push(BuilderIssue::new(
                    "etc_sideboard_size",
                    format!(
                        "乐队备牌需为 {} 张（当前 {} 张）",
                        ETC_SIDEBOARD_SIZE, group_total
                    ),
                    None,
                    Some(owner_dbf),
                ));
            }
            let mut etc_canonical_seen: BTreeMap<String, u32> = BTreeMap::new();
            for (&dbf_id, &count) in group {
                let info = card_db.get_by_dbf(dbf_id);
                let name = display_name(card_db, dbf_id);
                if count != 1 {
                    issues.push(BuilderIssue::new(
                        "sideboard_card_count",
                        format!("乐队备牌中的「{}」只能放 1 张", name),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                }
                let Some(info) = info else {
                    issues.push(BuilderIssue::new(
                        "card_missing",
                        format!("未识别的卡牌 #{}", dbf_id),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                    continue;
                };
                if fabled_main_by_dbf.contains_key(&dbf_id)
                    || fabled_companion_owner.contains_key(&dbf_id)
                {
                    issues.push(BuilderIssue::new(
                        "fabled_in_sideboard",
                        format!("奇闻卡牌「{}」不能放入乐队备牌", info.name),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                    continue;
                }
                if dbf_id == ETC_DBF_ID
                    || dbf_id == ZILLIAX_DBF_ID
                    || dbf_id == BEATRIX_DBF_ID
                    || is_etc_card_id(&info.card_id)
                    || is_zilliax_card_id(&info.card_id)
                    || is_beatrix_info(info)
                {
                    issues.push(BuilderIssue::new(
                        "sideboard_nested_owner",
                        format!("乐队备牌不能包含备牌拥有者卡牌「{}」", info.name),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                    continue;
                }
                if is_zilliax_module(info) {
                    issues.push(BuilderIssue::new(
                        "sideboard_module_token",
                        format!("奇利亚斯模块「{}」不能放入乐队备牌", info.name),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                    continue;
                }
                if is_default_hero_portrait(info) {
                    issues.push(BuilderIssue::new(
                        "default_hero_card",
                        format!("默认英雄头像「{}」不能加入套牌", info.name),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                    continue;
                }
                if !info.collectible {
                    issues.push(BuilderIssue::new(
                        "card_not_collectible",
                        format!("「{}」不是可收藏卡牌", info.name),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                }
                if !card_type_allowed(info) {
                    issues.push(BuilderIssue::new(
                        "card_type_invalid",
                        format!("「{}」不是可加入套牌的卡牌类型", info.name),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                }
                if !card_matches_class(info, &hero_class) {
                    issues.push(BuilderIssue::new(
                        "card_class_illegal",
                        format!("「{}」不属于当前职业", info.name),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                }
                if !is_set_legal_for_format(&info.set, format) {
                    let mode = if format == 2 { "标准" } else { "狂野" };
                    issues.push(BuilderIssue::new(
                        "card_set_illegal",
                        format!("「{}」不属于{}模式", info.name, mode),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                }
                let canonical = canonical_card_key(&info.card_id, &info.name);
                if let Some(prev_dbf) = etc_canonical_seen.get(&canonical) {
                    if *prev_dbf != dbf_id {
                        issues.push(BuilderIssue::new(
                            "etc_sideboard_duplicate",
                            format!(
                                "乐队备牌中的「{}」重复携带了重印版本（每张限 1 张）",
                                info.name
                            ),
                            Some(dbf_id),
                            Some(owner_dbf),
                        ));
                    }
                } else {
                    etc_canonical_seen.insert(canonical, dbf_id);
                }
                etc_sideboard_infos.push(info);
            }
        } else if owner_is_beatrix {
            if group_total != BEATRIX_SIDEBOARD_SIZE {
                issues.push(BuilderIssue::new(
                    "beatrix_sideboard_size",
                    format!(
                        "指挥官碧阿崔克丝需选择 {} 张 2 费随从（当前 {} 张）",
                        BEATRIX_SIDEBOARD_SIZE, group_total
                    ),
                    None,
                    Some(owner_dbf),
                ));
            }
            for (&dbf_id, &count) in group {
                let info = card_db.get_by_dbf(dbf_id);
                let name = display_name(card_db, dbf_id);
                if count != 1 {
                    issues.push(BuilderIssue::new(
                        "sideboard_card_count",
                        format!("指挥官碧阿崔克丝中的「{}」只能放 1 张", name),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                }
                let Some(info) = info else {
                    issues.push(BuilderIssue::new(
                        "card_missing",
                        format!("未识别的卡牌 #{}", dbf_id),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                    continue;
                };
                if fabled_main_by_dbf.contains_key(&dbf_id)
                    || fabled_companion_owner.contains_key(&dbf_id)
                {
                    issues.push(BuilderIssue::new(
                        "fabled_in_sideboard",
                        format!("奇闻卡牌「{}」不能放入指挥官碧阿崔克丝", info.name),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                    continue;
                }
                if dbf_id == ETC_DBF_ID
                    || dbf_id == ZILLIAX_DBF_ID
                    || dbf_id == BEATRIX_DBF_ID
                    || is_etc_card_id(&info.card_id)
                    || is_zilliax_card_id(&info.card_id)
                    || is_beatrix_info(info)
                {
                    issues.push(BuilderIssue::new(
                        "sideboard_nested_owner",
                        format!("指挥官碧阿崔克丝不能包含备牌拥有者卡牌「{}」", info.name),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                    continue;
                }
                if is_zilliax_module(info) {
                    issues.push(BuilderIssue::new(
                        "sideboard_module_token",
                        format!("奇利亚斯模块「{}」不能放入指挥官碧阿崔克丝", info.name),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                    continue;
                }
                if is_default_hero_portrait(info) {
                    issues.push(BuilderIssue::new(
                        "default_hero_card",
                        format!("默认英雄头像「{}」不能加入套牌", info.name),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                    continue;
                }
                if !info.collectible {
                    issues.push(BuilderIssue::new(
                        "card_not_collectible",
                        format!("「{}」不是可收藏卡牌", info.name),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                }
                if !info.card_type.trim().eq_ignore_ascii_case("MINION") {
                    issues.push(BuilderIssue::new(
                        "beatrix_not_minion",
                        format!("「{}」不是随从牌（指挥官碧阿崔克丝只能放入 2 费随从）", info.name),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                }
                if info.cost != 2 {
                    issues.push(BuilderIssue::new(
                        "beatrix_invalid_cost",
                        format!(
                            "「{}」法力值消耗为 {}（指挥官碧阿崔克丝只能放入 2 费随从）",
                            info.name, info.cost
                        ),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                }
                if !card_matches_class(info, &hero_class) {
                    issues.push(BuilderIssue::new(
                        "card_class_illegal",
                        format!("「{}」不属于当前职业", info.name),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                }
                if !is_set_legal_for_format(&info.set, format) {
                    let mode = if format == 2 { "标准" } else { "狂野" };
                    issues.push(BuilderIssue::new(
                        "card_set_illegal",
                        format!("「{}」不属于{}模式", info.name, mode),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                }
                let canonical = canonical_card_key(&info.card_id, &info.name);
                if main_canonical_keys.contains(&canonical) {
                    issues.push(BuilderIssue::new(
                        "beatrix_main_conflict",
                        format!("已放入指挥官碧阿崔克丝的「{}」不能再加入主牌库", info.name),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                }
                etc_sideboard_infos.push(info);
            }
        } else {
            if group_total != ZILLIAX_MODULE_COUNT {
                issues.push(BuilderIssue::new(
                    "zilliax_module_size",
                    format!(
                        "奇利亚斯模块需选择 {} 个（当前 {} 个）",
                        ZILLIAX_MODULE_COUNT, group_total
                    ),
                    None,
                    Some(owner_dbf),
                ));
            }
            for (&dbf_id, &count) in group {
                let name = display_name(card_db, dbf_id);
                if count != 1 {
                    issues.push(BuilderIssue::new(
                        "sideboard_card_count",
                        format!("奇利亚斯模块「{}」只能选择 1 个", name),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                }
                let Some(info) = card_db.get_by_dbf(dbf_id) else {
                    issues.push(BuilderIssue::new(
                        "card_missing",
                        format!("未识别的卡牌 #{}", dbf_id),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                    continue;
                };
                // Zilliax modules are non-collectible tokens: explicitly allow valid modules.
                if !is_zilliax_module(info) {
                    issues.push(BuilderIssue::new(
                        "zilliax_invalid_module",
                        format!("「{}」不是合法的奇利亚斯模块", info.name),
                        Some(dbf_id),
                        Some(owner_dbf),
                    ));
                }
            }
        }
    }

    if let Some(owner) = etc_owner_main {
        if !sb_counts.contains_key(&owner) {
            issues.push(BuilderIssue::new(
                "etc_sideboard_size",
                format!("乐队备牌需为 {} 张（当前 0 张）", ETC_SIDEBOARD_SIZE),
                None,
                Some(owner),
            ));
        }
    }
    if let Some(owner) = zilliax_owner_main {
        if !sb_counts.contains_key(&owner) {
            issues.push(BuilderIssue::new(
                "zilliax_module_size",
                format!("奇利亚斯模块需选择 {} 个（当前 0 个）", ZILLIAX_MODULE_COUNT),
                None,
                Some(owner),
            ));
        }
    }
    if let Some(owner) = beatrix_owner_main {
        if !sb_counts.contains_key(&owner) {
            issues.push(BuilderIssue::new(
                "beatrix_sideboard_size",
                format!(
                    "指挥官碧阿崔克丝需选择 {} 张 2 费随从（当前 0 张）",
                    BEATRIX_SIDEBOARD_SIZE
                ),
                None,
                Some(owner),
            ));
        }
    }

    let mut runes = RuneCost::default();
    for info in main_infos.iter().chain(etc_sideboard_infos.iter()) {
        if let Some(rc) = &info.rune_cost {
            runes.blood = runes.blood.max(rc.blood);
            runes.frost = runes.frost.max(rc.frost);
            runes.unholy = runes.unholy.max(rc.unholy);
        }
    }
    let rune_total = runes.blood + runes.frost + runes.unholy;
    if rune_total > 3 {
        issues.push(BuilderIssue::new(
            "dk_runes_exceed",
            format!(
                "死亡骑士符文超限：血{} 冰{} 邪{}（合计 {}，上限 3）",
                runes.blood, runes.frost, runes.unholy, rune_total
            ),
            None,
            None,
        ));
    }

    let mut normalized: Vec<DeckCardEntry> = Vec::new();
    for (&dbf_id, &count) in &main_counts {
        normalized.push(DeckCardEntry {
            dbf_id,
            count,
            sideboard_owner: None,
        });
    }
    for (&owner, group) in &sb_counts {
        for (&dbf_id, &count) in group {
            normalized.push(DeckCardEntry {
                dbf_id,
                count,
                sideboard_owner: Some(owner),
            });
        }
    }

    ValidatedBuiltDeck {
        hero_class,
        hero_dbf_id,
        format,
        cards: normalized,
        total_cards: main_total,
        has_renathal,
        runes,
        issues,
    }
}

/// Remove every sideboard entry owned by `owner_dbf_id` (cascade when that owner leaves the deck).
pub fn cascade_remove_sideboards(cards: &mut Vec<DeckCardEntry>, owner_dbf_id: u32) {
    cards.retain(|c| c.sideboard_owner != Some(owner_dbf_id));
}

/// Strip sideboard entries whose owner is no longer present in the mainboard.
pub fn strip_orphan_sideboards(cards: &[DeckCardEntry]) -> Vec<DeckCardEntry> {
    let owners: BTreeSet<u32> = cards
        .iter()
        .filter(|c| c.sideboard_owner.is_none() && c.count > 0)
        .map(|c| c.dbf_id)
        .collect();
    cards
        .iter()
        .filter(|c| match c.sideboard_owner {
            None => true,
            Some(owner) => owners.contains(&owner),
        })
        .cloned()
        .collect()
}

fn build_deck_text(name: &str, validated: &ValidatedBuiltDeck, card_db: &CardDb) -> String {
    let mut lines: Vec<String> = Vec::new();
    lines.push(format!("### {}", name));
    lines.push(format!("# 职业：{}", class_display_zh(&validated.hero_class)));
    lines.push(format!(
        "# 模式：{}",
        if validated.format == 2 {
            "标准模式"
        } else {
            "狂野模式"
        }
    ));
    lines.push("#".to_string());

    let mut main_rows: Vec<(i32, String, u32, u32)> = validated
        .cards
        .iter()
        .filter(|c| c.sideboard_owner.is_none())
        .map(|c| {
            let info = card_db.get_by_dbf(c.dbf_id);
            (
                info.map(|i| i.cost).unwrap_or(0),
                info.map(|i| i.name.clone())
                    .unwrap_or_else(|| format!("卡牌 #{}", c.dbf_id)),
                c.count,
                c.dbf_id,
            )
        })
        .collect();
    main_rows.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.3.cmp(&b.3))
    });
    for (cost, card_name, count, _) in main_rows {
        lines.push(format!("# {}x ({}) {}", count, cost, card_name));
    }

    let mut groups: BTreeMap<u32, Vec<&DeckCardEntry>> = BTreeMap::new();
    for entry in validated.cards.iter().filter(|c| c.sideboard_owner.is_some()) {
        groups
            .entry(entry.sideboard_owner.unwrap())
            .or_default()
            .push(entry);
    }
    for (owner, entries) in groups {
        let owner_info = card_db.get_by_dbf(owner);
        let owner_name = owner_info
            .map(|i| i.name.clone())
            .unwrap_or_else(|| format!("卡牌 #{}", owner));
        let label = if owner_info.is_some_and(|i| is_etc_card_id(&i.card_id)) || owner == ETC_DBF_ID {
            "乐队备牌"
        } else if owner_info.is_some_and(|i| is_zilliax_card_id(&i.card_id))
            || owner == ZILLIAX_DBF_ID
        {
            "奇利亚斯模块"
        } else if owner_info.is_some_and(is_beatrix_info) || owner == BEATRIX_DBF_ID {
            "内置随从"
        } else {
            "备牌"
        };
        lines.push(format!("# {}（{}）", label, owner_name));
        let mut rows: Vec<(i32, String, u32)> = entries
            .iter()
            .map(|c| {
                let info = card_db.get_by_dbf(c.dbf_id);
                (
                    info.map(|i| i.cost).unwrap_or(0),
                    info.map(|i| i.name.clone())
                        .unwrap_or_else(|| format!("卡牌 #{}", c.dbf_id)),
                    c.count,
                )
            })
            .collect();
        rows.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        for (cost, card_name, count) in rows {
            lines.push(format!("# {}x ({}) {}", count, cost, card_name));
        }
    }

    lines.join("\n")
}

/// Validate + encode a built deck into an official `AAE...` code and annotated text.
pub fn encode_validated_deck(
    name: &str,
    validated: &ValidatedBuiltDeck,
    card_db: &CardDb,
) -> Result<BuiltDeck, String> {
    validated.require_valid()?;
    let decoded = DecodedDeck {
        format: validated.format,
        heroes: vec![validated.hero_dbf_id],
        cards: validated.cards.clone(),
    };
    let deck_code = encode_deck_string(&decoded);
    let deck_text = format!("{}\n{}", build_deck_text(name, validated, card_db), deck_code);
    Ok(BuiltDeck {
        name: name.to_string(),
        hero_class: validated.hero_class.clone(),
        hero_dbf_id: validated.hero_dbf_id,
        format: validated.format,
        deck_code,
        deck_text,
        cards: validated.cards.clone(),
        total_cards: validated.total_cards,
    })
}

/// Build the metadata used by the frontend deck builder (real Zilliax modules from the loaded
/// card database, standard/wild set lists, default hero dbfIds).
pub fn build_deck_builder_meta(card_db: &CardDb) -> DeckBuilderMeta {
    let mut zilliax_modules: Vec<ZilliaxModule> = card_db
        .iter_cards()
        .filter(|info| is_zilliax_module(info))
        .map(|info| ZilliaxModule {
            dbf_id: info.dbf_id,
            card_id: info.card_id.clone(),
            name: info.name.clone(),
            cost: info.cost,
            attack: info.attack,
            health: info.health,
            text: info.text.clone(),
        })
        .collect();
    zilliax_modules.sort_by(|a, b| {
        a.cost
            .cmp(&b.cost)
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.dbf_id.cmp(&b.dbf_id))
    });
    let classes: Vec<BuilderClassInfo> = CONSTRUCTED_CLASSES
        .iter()
        .filter_map(|class| {
            class_to_default_hero_dbf(class).map(|hero_dbf_id| BuilderClassInfo {
                class_id: class.to_string(),
                name_zh: class_display_zh(class).to_string(),
                hero_dbf_id,
            })
        })
        .collect();
    DeckBuilderMeta {
        zilliax_modules,
        fabled_packages: resolve_fabled_packages(card_db),
        standard_sets: STANDARD_SETS.iter().map(|s| s.to_string()).collect(),
        excluded_sets: EXCLUDED_SETS.iter().map(|s| s.to_string()).collect(),
        classes,
        etc_card_id: ETC_CARD_ID.to_string(),
        etc_dbf_id: ETC_DBF_ID,
        zilliax_card_id: ZILLIAX_CARD_ID.to_string(),
        zilliax_dbf_id: ZILLIAX_DBF_ID,
        beatrix_card_id: BEATRIX_CARD_ID.to_string(),
        beatrix_dbf_id: BEATRIX_DBF_ID,
        renathal_card_ids: RENATHAL_CARD_IDS.iter().map(|s| s.to_string()).collect(),
        renathal_dbf_ids: RENATHAL_DBF_IDS.to_vec(),
        default_deck_size: DEFAULT_DECK_SIZE,
        renathal_deck_size: RENATHAL_DECK_SIZE,
        max_etc_sideboard: ETC_SIDEBOARD_SIZE,
        max_zilliax_modules: ZILLIAX_MODULE_COUNT,
        max_beatrix_sideboard: BEATRIX_SIDEBOARD_SIZE,
    }
}

/// Persist a validated built deck, enforcing the in-game protection rule and keeping the
/// live tracking deck in sync. Returns `(saved_deck, active_deck_updated)`.
pub fn save_built_deck_in_storage(
    storage: &Storage,
    gs: &mut GameState,
    deck_id: Option<&str>,
    name: &str,
    hero_class: &str,
    format: u32,
    cards: Vec<DeckCardEntry>,
    deck_code: &str,
    now: i64,
) -> Result<(Deck, bool), String> {
    let existing = match deck_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => Some(
            storage
                .get_deck(id)?
                .ok_or_else(|| "卡组不存在".to_string())?,
        ),
        None => None,
    };
    if let Some(old) = &existing {
        if gs.in_game && gs.active_deck.as_ref().map(|d| d.id.as_str()) == Some(old.id.as_str()) {
            return Err("对局进行中不可修改当前正在追踪的卡组，请另存为新卡组".to_string());
        }
    }
    let id = existing
        .as_ref()
        .map(|d| d.id.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let created_at = existing.as_ref().map(|d| d.created_at).unwrap_or(now);
    let saved = Deck {
        id,
        name: name.to_string(),
        hero_class: hero_class.to_string(),
        format,
        deck_code: deck_code.to_string(),
        cards,
        created_at,
        updated_at: now.max(created_at),
        // Let Storage::upsert_deck preserve bindings for an identical build and drop
        // stale HSGuru bindings when the build changed.
        hsguru_deck_id: None,
        hsguru_archetype: None,
    };
    let saved_id = saved.id.clone();
    storage.upsert_deck(&saved)?;
    // Read back the authoritative row so signature-preserved HSGuru bindings stay
    // consistent between SQLite and the in-memory active deck.
    let saved = storage.get_deck(&saved_id)?.unwrap_or(saved);
    let active_updated = gs.active_deck.as_ref().map(|d| d.id.as_str()) == Some(saved.id.as_str());
    if active_updated {
        gs.set_active_deck(Some(saved.clone()));
    }
    Ok((saved, active_updated))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::card_db::CardDb;
    use crate::models::CardInfo;
    use std::path::PathBuf;

    fn test_db() -> CardDb {
        let mut db = CardDb::new(PathBuf::new(), "zhCN");
        db.source = "disk-cache".to_string();
        db
    }

    fn card(
        dbf_id: u32,
        card_id: &str,
        name: &str,
        cost: i32,
        class: &str,
        rarity: &str,
        card_type: &str,
        set: &str,
        collectible: bool,
        attack: Option<i32>,
        health: Option<i32>,
        runes: Option<(u32, u32, u32)>,
    ) -> CardInfo {
        CardInfo {
            dbf_id,
            card_id: card_id.to_string(),
            name: name.to_string(),
            cost,
            card_class: class.to_string(),
            rarity: rarity.to_string(),
            card_type: card_type.to_string(),
            text: String::new(),
            attack,
            health,
            durability: None,
            armor: None,
            set: set.to_string(),
            mechanics: vec![],
            collectible,
            spell_school: None,
            races: vec![],
            classes: vec![],
            referenced_tags: vec![],
            flavor: None,
            artist: None,
            rune_cost: runes.map(|(blood, frost, unholy)| RuneCost {
                blood,
                frost,
                unholy,
            }),
        }
    }

    fn insert(db: &mut CardDb, info: CardInfo) {
        db.insert_card_for_test(info);
    }

    fn main(dbf_id: u32, count: u32) -> DeckCardEntry {
        DeckCardEntry {
            dbf_id,
            count,
            sideboard_owner: None,
        }
    }

    fn sb(dbf_id: u32, count: u32, owner: u32) -> DeckCardEntry {
        DeckCardEntry {
            dbf_id,
            count,
            sideboard_owner: Some(owner),
        }
    }

    /// Insert a simple standard mage filler set: 2 copies each, 15 distinct cards = 30 cards.
    fn insert_filler(db: &mut CardDb, prefix: u32) -> Vec<DeckCardEntry> {
        let mut cards = Vec::new();
        for i in 0..15u32 {
            let dbf = prefix + i;
            insert(
                db,
                card(
                    dbf,
                    &format!("TEST_FILLER_{}", dbf),
                    &format!("填充卡 {}", dbf),
                    (i % 7) as i32,
                    "MAGE",
                    "COMMON",
                    "SPELL",
                    "CORE",
                    true,
                    None,
                    None,
                    None,
                ),
            );
            cards.push(main(dbf, 2));
        }
        cards
    }

    #[test]
    fn test_class_to_default_hero_dbf_roundtrip_all_eleven_classes() {
        for class in CONSTRUCTED_CLASSES {
            let hero = class_to_default_hero_dbf(class).expect("class must map");
            let decoded = crate::deck_code::decode_deck_string(&encode_deck_string(&DecodedDeck {
                format: 2,
                heroes: vec![hero],
                cards: vec![main(1, 1)],
            }))
            .expect("decode");
            assert_eq!(decoded.heroes, vec![hero]);
            assert_eq!(
                crate::models::hero_dbf_to_class(decoded.heroes[0]),
                *class,
                "hero dbf {} for {}",
                hero,
                class
            );
            let resolved = crate::deck_support::resolve_deck_hero_class(hero, &[], &test_db());
            assert_eq!(resolved, *class);
        }
        assert_eq!(class_to_default_hero_dbf("NEUTRAL"), None);
        assert_eq!(class_to_default_hero_dbf("nonsense"), None);
    }

    #[test]
    fn test_validate_valid_30_card_standard_deck_and_encode() {
        let mut db = test_db();
        let cards = insert_filler(&mut db, 10_000);
        let validated = validate_built_deck(&db, "MAGE", 2, &cards);
        assert!(validated.is_valid(), "issues: {:?}", validated.issues);
        assert_eq!(validated.total_cards, 30);
        assert!(!validated.has_renathal);
        let built = encode_validated_deck("测试法", &validated, &db).unwrap();
        assert!(built.deck_code.starts_with("AAE"));
        assert!(built.deck_text.contains("### 测试法"));
        assert!(built.deck_text.contains("# 职业：法师"));
        assert!(built.deck_text.contains("# 模式：标准模式"));
        assert!(built.deck_text.contains(&built.deck_code));
        let decoded = crate::deck_code::decode_deck_string(&built.deck_code).unwrap();
        assert_eq!(decoded.format, 2);
        assert_eq!(decoded.heroes, vec![637]);
        assert_eq!(decoded.cards.iter().map(|c| c.count).sum::<u32>(), 30);
    }

    #[test]
    fn test_copy_limits_and_deck_size_rules() {
        let mut db = test_db();
        let cards = insert_filler(&mut db, 20_000);
        // Legendary duplicated (2 copies) -> copy limit error.
        insert(
            &mut db,
            card(
                99_001,
                "TEST_LEG",
                "传说测试",
                5,
                "MAGE",
                "LEGENDARY",
                "MINION",
                "CORE",
                true,
                Some(5),
                Some(5),
                None,
            ),
        );
        let mut dup = cards.clone();
        // Replace one filler pair with 2 copies of a legendary so total stays 30.
        dup.pop();
        dup.push(main(99_001, 2));
        let validated = validate_built_deck(&db, "MAGE", 2, &dup);
        // Total is 30 (28 + 2 legendary) and legendary count 2.
        assert_eq!(validated.total_cards, 30);
        assert!(validated
            .issues
            .iter()
            .any(|i| i.code == "card_copy_limit" && i.dbf_id == Some(99_001)));

        // Under-size 29 cards.
        let mut under = cards.clone();
        under[0].count = 1;
        let small = validate_built_deck(&db, "MAGE", 2, &under);
        assert!(small.issues.iter().any(|i| i.code == "deck_size_under"));

        // Over-size 31.
        let mut over = cards.clone();
        over.push(main(99_999_001, 1));
        let big = validate_built_deck(&db, "MAGE", 2, &over);
        assert!(big.issues.iter().any(|i| i.code == "deck_size_over"));
    }

    #[test]
    fn test_class_and_mode_legality() {
        let mut db = test_db();
        let cards = insert_filler(&mut db, 30_000);
        // Wrong class card.
        insert(
            &mut db,
            card(
                99_002,
                "TEST_PRIEST",
                "牧师测试",
                1,
                "PRIEST",
                "COMMON",
                "SPELL",
                "CORE",
                true,
                None,
                None,
                None,
            ),
        );
        let mut wrong = cards.clone();
        wrong[0].count = 1;
        wrong.push(main(99_002, 1));
        let validated = validate_built_deck(&db, "MAGE", 2, &wrong);
        assert!(validated
            .issues
            .iter()
            .any(|i| i.code == "card_class_illegal" && i.dbf_id == Some(99_002)));

        // Wild-only card in standard deck.
        insert(
            &mut db,
            card(
                99_003,
                "TEST_WILD",
                "狂野测试",
                1,
                "MAGE",
                "COMMON",
                "SPELL",
                "LEGACY",
                true,
                None,
                None,
                None,
            ),
        );
        let mut wild_card = cards.clone();
        wild_card[0].count = 1;
        wild_card.push(main(99_003, 1));
        let std = validate_built_deck(&db, "MAGE", 2, &wild_card);
        assert!(std
            .issues
            .iter()
            .any(|i| i.code == "card_set_illegal" && i.dbf_id == Some(99_003)));
        let wild = validate_built_deck(&db, "MAGE", 1, &wild_card);
        assert!(wild.is_valid(), "issues: {:?}", wild.issues);

        // Multi-class card: legal only when hero class is in classes.
        let mut dual = card(
            99_004,
            "TEST_DUAL",
            "双职业测试",
            2,
            "NEUTRAL",
            "COMMON",
            "SPELL",
            "CORE",
            true,
            None,
            None,
            None,
        );
        dual.classes = vec!["MAGE".to_string(), "PRIEST".to_string()];
        assert!(card_matches_class(&dual, "MAGE"));
        assert!(card_matches_class(&dual, "PRIEST"));
        assert!(!card_matches_class(&dual, "WARRIOR"));
        let pure_neutral = card(
            99_005,
            "TEST_NEUTRAL",
            "纯中立测试",
            2,
            "NEUTRAL",
            "COMMON",
            "MINION",
            "CORE",
            true,
            Some(2),
            Some(2),
            None,
        );
        assert!(card_matches_class(&pure_neutral, "WARRIOR"));
        assert!(!card_matches_class(&pure_neutral, "NEUTRAL"));
    }

    #[test]
    fn test_renathal_expands_target_to_40_and_set_legality() {
        let mut db = test_db();
        let mut cards = insert_filler(&mut db, 40_000);
        insert(
            &mut db,
            card(
                79767,
                "REV_018",
                "雷纳索尔王子",
                3,
                "NEUTRAL",
                "LEGENDARY",
                "MINION",
                "REVENDRETH",
                true,
                Some(3),
                Some(4),
                None,
            ),
        );
        // Extra 5 distinct filler cards (10 more copies) so a 40-card deck is reachable.
        let mut extra: Vec<DeckCardEntry> = Vec::new();
        for i in 0..5u32 {
            let dbf = 45_000 + i;
            insert(
                &mut db,
                card(
                    dbf,
                    &format!("TEST_EXTRA_{}", dbf),
                    &format!("额外卡 {}", dbf),
                    7,
                    "MAGE",
                    "COMMON",
                    "SPELL",
                    "CORE",
                    true,
                    None,
                    None,
                    None,
                ),
            );
            extra.push(main(dbf, 2));
        }

        // 30-card deck with Renathal must fail (target 40): 29 filler + Renathal = 30.
        cards[0].count = 1;
        cards.push(main(79767, 1));
        let short = validate_built_deck(&db, "MAGE", 1, &cards);
        assert!(short.has_renathal);
        assert_eq!(short.total_cards, 30);
        assert!(short.issues.iter().any(|i| i.code == "deck_size_under"));
        assert!(short.issues.iter().any(|i| i.message.contains("40")));

        // Wild mode is fine once we reach 40 cards (29 filler + 10 extra + Renathal = 40).
        cards.extend(extra.iter().cloned());
        let valid = validate_built_deck(&db, "MAGE", 1, &cards);
        assert_eq!(valid.total_cards, 40);
        assert!(valid.is_valid(), "issues: {:?}", valid.issues);

        // Standard mode: REV_018 (REVENDRETH) is wild-only and must be flagged illegal.
        let std = validate_built_deck(&db, "MAGE", 2, &cards);
        assert!(std
            .issues
            .iter()
            .any(|i| i.code == "card_set_illegal" && i.dbf_id == Some(79767)));

        // Removing Renathal leaves 39 cards -> over 30, clear message.
        let without: Vec<DeckCardEntry> = cards.iter().filter(|c| c.dbf_id != 79767).cloned().collect();
        assert_eq!(without.iter().map(|c| c.count).sum::<u32>(), 39);
        let over = validate_built_deck(&db, "MAGE", 1, &without);
        assert!(!over.has_renathal);
        assert!(over.issues.iter().any(|i| i.code == "deck_size_over"));
        assert!(over
            .issues
            .iter()
            .any(|i| i.message.contains("雷纳索尔已移除")));
    }

    #[test]
    fn test_death_knight_rune_limits_include_etc_sideboard() {
        let mut db = test_db();
        let mut cards = insert_filler_with_class(&mut db, 50_000, "DEATHKNIGHT");
        insert(
            &mut db,
            card(
                88_001,
                "TEST_DK_2B",
                "双血卡",
                3,
                "DEATHKNIGHT",
                "RARE",
                "SPELL",
                "CORE",
                true,
                None,
                None,
                Some((2, 0, 0)),
            ),
        );
        insert(
            &mut db,
            card(
                88_002,
                "TEST_DK_2F",
                "双冰卡",
                3,
                "DEATHKNIGHT",
                "RARE",
                "SPELL",
                "CORE",
                true,
                None,
                None,
                Some((0, 2, 0)),
            ),
        );
        // 2 blood + 2 frost = 4 > 3 -> invalid.
        cards[0].count = 1;
        cards[1].count = 1;
        cards.push(main(88_001, 1));
        cards.push(main(88_002, 1));
        let bad = validate_built_deck(&db, "DEATHKNIGHT", 2, &cards);
        assert_eq!((bad.runes.blood, bad.runes.frost, bad.runes.unholy), (2, 2, 0));
        assert!(bad.issues.iter().any(|i| i.code == "dk_runes_exceed"));

        // 2 blood + 1 frost = 3 -> valid.
        insert(
            &mut db,
            card(
                88_003,
                "TEST_DK_1F",
                "单冰卡",
                1,
                "DEATHKNIGHT",
                "COMMON",
                "SPELL",
                "CORE",
                true,
                None,
                None,
                Some((0, 1, 0)),
            ),
        );
        cards.pop();
        cards.push(main(88_003, 1));
        let ok = validate_built_deck(&db, "DEATHKNIGHT", 2, &cards);
        assert_eq!((ok.runes.blood, ok.runes.frost, ok.runes.unholy), (2, 1, 0));
        assert!(ok.is_valid(), "issues: {:?}", ok.issues);

        // ETC sideboard contributes to rune maxima: add 3-blood card in sideboard -> 3+1=4.
        insert(
            &mut db,
            card(
                88_004,
                "TEST_DK_3B",
                "三血卡",
                5,
                "DEATHKNIGHT",
                "RARE",
                "MINION",
                "CORE",
                true,
                Some(5),
                Some(5),
                Some((3, 0, 0)),
            ),
        );
        // ETC is wild (seed/CORE); put in wild test DB card set CORE so standard works.
        insert(
            &mut db,
            card(
                90749,
                "ETC_080",
                "乐队经理精英牛头人酋长",
                4,
                "NEUTRAL",
                "LEGENDARY",
                "MINION",
                "CORE",
                true,
                Some(4),
                Some(4),
                None,
            ),
        );
        cards[2].count = 1; // make room for ETC
        cards.push(main(90749, 1));
        for i in 0..3 {
            insert(
                &mut db,
                card(
                    88_100 + i,
                    &format!("TEST_SB_{}", i),
                    &format!("备牌 {}", i),
                    2,
                    "DEATHKNIGHT",
                    "COMMON",
                    "SPELL",
                    "CORE",
                    true,
                    None,
                    None,
                    None,
                ),
            );
        }
        cards.push(sb(88_004, 1, 90749));
        cards.push(sb(88_100, 1, 90749));
        cards.push(sb(88_101, 1, 90749));
        let with_sb = validate_built_deck(&db, "DEATHKNIGHT", 2, &cards);
        assert_eq!(
            (with_sb.runes.blood, with_sb.runes.frost, with_sb.runes.unholy),
            (3, 1, 0)
        );
        assert!(with_sb.issues.iter().any(|i| i.code == "dk_runes_exceed"));
        assert!(!with_sb
            .issues
            .iter()
            .any(|i| i.code == "etc_sideboard_size"));
    }

    fn insert_filler_with_class(db: &mut CardDb, prefix: u32, class: &str) -> Vec<DeckCardEntry> {
        let mut cards = Vec::new();
        for i in 0..15u32 {
            let dbf = prefix + i;
            insert(
                db,
                card(
                    dbf,
                    &format!("TEST_FILLER_{}", dbf),
                    &format!("填充卡 {}", dbf),
                    (i % 7) as i32,
                    class,
                    "COMMON",
                    "SPELL",
                    "CORE",
                    true,
                    None,
                    None,
                    None,
                ),
            );
            cards.push(main(dbf, 2));
        }
        cards
    }

    #[test]
    fn test_etc_sideboard_validation_rules() {
        let mut db = test_db();
        let mut cards = insert_filler(&mut db, 60_000);
        insert(
            &mut db,
            card(
                90749,
                "ETC_080",
                "乐队经理精英牛头人酋长",
                4,
                "NEUTRAL",
                "LEGENDARY",
                "MINION",
                "CORE",
                true,
                Some(4),
                Some(4),
                None,
            ),
        );
        for i in 0..5 {
            insert(
                &mut db,
                card(
                    66_000 + i,
                    &format!("TEST_ETC_SB_{}", i),
                    &format!("备牌卡 {}", i),
                    i as i32,
                    "MAGE",
                    "COMMON",
                    "SPELL",
                    "CORE",
                    true,
                    None,
                    None,
                    None,
                ),
            );
        }
        // Replace one filler pair with ETC.
        cards[0].count = 1;
        cards.push(main(90749, 1));
        // Missing sideboard entirely.
        let missing = validate_built_deck(&db, "MAGE", 2, &cards);
        assert!(missing
            .issues
            .iter()
            .any(|i| i.code == "etc_sideboard_size" && i.message.contains("当前 0 张")));

        // Only 2 sideboard cards -> invalid.
        let mut two = cards.clone();
        two.push(sb(66_000, 1, 90749));
        two.push(sb(66_001, 1, 90749));
        let short = validate_built_deck(&db, "MAGE", 2, &two);
        assert!(short
            .issues
            .iter()
            .any(|i| i.code == "etc_sideboard_size" && i.message.contains("当前 2 张")));

        // 3 distinct sideboard cards -> valid.
        let mut good = two.clone();
        good.push(sb(66_002, 1, 90749));
        let ok = validate_built_deck(&db, "MAGE", 2, &good);
        assert!(ok.is_valid(), "issues: {:?}", ok.issues);

        // Same card twice in sideboard -> count must be 1 + size becomes 3? aggregated 2 + other 1 = 3.
        let mut dup_sb = cards.clone();
        dup_sb.push(sb(66_000, 2, 90749));
        dup_sb.push(sb(66_001, 1, 90749));
        let dup = validate_built_deck(&db, "MAGE", 2, &dup_sb);
        assert!(dup.issues.iter().any(|i| i.code == "sideboard_card_count"));

        // Nested owner (ETC) inside ETC sideboard -> rejected.
        let mut nested = cards.clone();
        nested.push(sb(90749, 1, 90749));
        nested.push(sb(66_000, 1, 90749));
        nested.push(sb(66_001, 1, 90749));
        let nested_res = validate_built_deck(&db, "MAGE", 2, &nested);
        assert!(nested_res
            .issues
            .iter()
            .any(|i| i.code == "sideboard_nested_owner"));

        // Orphan sideboard owner (not in main) -> rejected.
        let mut orphan = cards.clone();
        orphan.pop(); // remove ETC from main
        orphan.push(sb(66_000, 1, 90749));
        let orphan_res = validate_built_deck(&db, "MAGE", 2, &orphan);
        assert!(orphan_res
            .issues
            .iter()
            .any(|i| i.code == "orphan_sideboard"));

        // Unsupported sideboard owner (normal card in main) -> rejected.
        let mut normal_owner = cards.clone();
        normal_owner.push(sb(66_000, 1, 60_000));
        let unsupported = validate_built_deck(&db, "MAGE", 2, &normal_owner);
        assert!(unsupported
            .issues
            .iter()
            .any(|i| i.code == "unsupported_sideboard_owner"));
    }

    #[test]
    fn test_zilliax_modules_validation_and_seed_meta() {
        let mut db = test_db();
        let mut cards = insert_filler(&mut db, 70_000);
        insert(
            &mut db,
            card(
                102983,
                "TOY_330",
                "奇利亚斯豪华版3000型",
                0,
                "NEUTRAL",
                "LEGENDARY",
                "MINION",
                "CORE",
                true,
                Some(0),
                Some(0),
                None,
            ),
        );
        insert(
            &mut db,
            card(
                104944,
                "TOY_330t92",
                "递归模块",
                1,
                "NEUTRAL",
                "LEGENDARY",
                "MINION",
                "CORE",
                false,
                Some(1),
                Some(1),
                None,
            ),
        );
        insert(
            &mut db,
            card(
                104945,
                "TOY_330t93",
                "失控模块",
                2,
                "NEUTRAL",
                "LEGENDARY",
                "MINION",
                "CORE",
                false,
                Some(4),
                Some(4),
                None,
            ),
        );
        insert(
            &mut db,
            card(
                110440,
                "TOY_330t5",
                "奇利亚斯豪华版3000型",
                0,
                "NEUTRAL",
                "LEGENDARY",
                "MINION",
                "CORE",
                false,
                Some(0),
                Some(0),
                None,
            ),
        );
        cards[0].count = 1;
        cards.push(main(102983, 1));

        // Missing modules (0) -> invalid.
        let none = validate_built_deck(&db, "MAGE", 2, &cards);
        assert!(none
            .issues
            .iter()
            .any(|i| i.code == "zilliax_module_size" && i.message.contains("当前 0 个")));

        // One module -> invalid.
        let mut one = cards.clone();
        one.push(sb(104944, 1, 102983));
        let one_res = validate_built_deck(&db, "MAGE", 2, &one);
        assert!(one_res
            .issues
            .iter()
            .any(|i| i.code == "zilliax_module_size" && i.message.contains("当前 1 个")));

        // Two valid non-collectible modules -> explicitly allowed (no collectible issue).
        let mut two = one.clone();
        two.push(sb(104945, 1, 102983));
        let ok = validate_built_deck(&db, "MAGE", 2, &two);
        assert!(ok.is_valid(), "issues: {:?}", ok.issues);

        // Zero-stat placeholder token is not a valid module.
        let mut bad_module = one.clone();
        bad_module.push(sb(110440, 1, 102983));
        let bad = validate_built_deck(&db, "MAGE", 2, &bad_module);
        assert!(bad
            .issues
            .iter()
            .any(|i| i.code == "zilliax_invalid_module"));

        // Duplicate module placement -> count 1 rule.
        let mut dup = cards.clone();
        dup.push(sb(104944, 2, 102983));
        let dup_res = validate_built_deck(&db, "MAGE", 2, &dup);
        assert!(dup_res
            .issues
            .iter()
            .any(|i| i.code == "sideboard_card_count"));

        // Nested Zilliax inside ETC sideboard is rejected as a module token.
        insert(
            &mut db,
            card(
                90749,
                "ETC_080",
                "乐队经理精英牛头人酋长",
                4,
                "NEUTRAL",
                "LEGENDARY",
                "MINION",
                "CORE",
                true,
                Some(4),
                Some(4),
                None,
            ),
        );
        let mut nested = cards.clone();
        nested.push(main(90749, 1));
        nested.push(sb(104944, 1, 90749));
        nested.push(sb(70_000, 1, 90749));
        nested.push(sb(70_001, 1, 90749));
        let nested_res = validate_built_deck(&db, "MAGE", 2, &nested);
        assert!(nested_res
            .issues
            .iter()
            .any(|i| i.code == "sideboard_module_token"));
    }

    #[test]
    fn test_builtin_seed_exposes_real_zilliax_modules_and_class_meta() {
        let seed = CardDb::new(PathBuf::new(), "zhCN");
        let meta = build_deck_builder_meta(&seed);
        assert_eq!(meta.zilliax_modules.len(), 8, "seed must carry the 8 real modules");
        let ids: Vec<u32> = meta.zilliax_modules.iter().map(|m| m.dbf_id).collect();
        for expected in 104944..=104951u32 {
            assert!(ids.contains(&expected), "missing module dbf {}", expected);
        }
        for module in &meta.zilliax_modules {
            assert!(module.card_id.starts_with("TOY_330t"));
            assert!(module.cost > 0);
            assert!(module.attack.unwrap_or(0) > 0);
            assert!(module.health.unwrap_or(0) > 0);
        }
        assert_eq!(meta.classes.len(), 11);
        assert!(meta
            .classes
            .iter()
            .all(|c| class_to_default_hero_dbf(&c.class_id) == Some(c.hero_dbf_id)));
        assert!(meta.standard_sets.contains(&"CORE".to_string()));
        assert!(meta.excluded_sets.contains(&"CORE_HIDDEN".to_string()));
        assert_eq!(meta.renathal_card_ids.len(), 2);
    }

    #[test]
    fn test_hero_type_cards_allowed_but_default_hero_portrait_rejected() {
        let mut db = test_db();
        let mut cards = insert_filler(&mut db, 80_000);
        insert(
            &mut db,
            card(
                88_900,
                "CORE_EX1_323",
                "加拉克苏斯大王",
                8,
                "MAGE",
                "LEGENDARY",
                "HERO",
                "CORE",
                true,
                None,
                None,
                None,
            ),
        );
        let mut hero_filled = db.get_by_dbf(88_900).unwrap().clone();
        hero_filled.text = "战吼：装备一把3/8的武器。".to_string();
        insert(&mut db, hero_filled);
        insert(
            &mut db,
            card(
                88_901,
                "HERO_08",
                "吉安娜",
                0,
                "MAGE",
                "FREE",
                "HERO",
                "HERO_SKINS",
                true,
                None,
                None,
                None,
            ),
        );
        cards[0].count = 1;
        cards.push(main(88_900, 1));
        let ok = validate_built_deck(&db, "MAGE", 2, &cards);
        assert!(ok.is_valid(), "issues: {:?}", ok.issues);

        // Starter default hero portrait (HERO_* cost 0 empty text) is rejected.
        let mut with_starter = cards.clone();
        with_starter.pop();
        with_starter.push(main(88_901, 1));
        let bad = validate_built_deck(&db, "MAGE", 2, &with_starter);
        assert!(bad.issues.iter().any(|i| i.code == "default_hero_card"));
    }

    #[test]
    fn test_encode_roundtrip_with_etc_and_zilliax_sideboards() {
        let mut db = test_db();
        let wild_cards = insert_filler(&mut db, 85_000);
        // ETC + Zilliax are wild sets in this fixture.
        insert(
            &mut db,
            card(
                90749,
                "ETC_080",
                "乐队经理精英牛头人酋长",
                4,
                "NEUTRAL",
                "LEGENDARY",
                "MINION",
                "BATTLE_OF_THE_BANDS",
                true,
                Some(4),
                Some(4),
                None,
            ),
        );
        insert(
            &mut db,
            card(
                102983,
                "TOY_330",
                "奇利亚斯豪华版3000型",
                0,
                "NEUTRAL",
                "LEGENDARY",
                "MINION",
                "WHIZBANGS_WORKSHOP",
                true,
                Some(0),
                Some(0),
                None,
            ),
        );
        insert(
            &mut db,
            card(
                104944,
                "TOY_330t92",
                "递归模块",
                1,
                "NEUTRAL",
                "LEGENDARY",
                "MINION",
                "WHIZBANGS_WORKSHOP",
                false,
                Some(1),
                Some(1),
                None,
            ),
        );
        insert(
            &mut db,
            card(
                104945,
                "TOY_330t93",
                "失控模块",
                2,
                "NEUTRAL",
                "LEGENDARY",
                "MINION",
                "WHIZBANGS_WORKSHOP",
                false,
                Some(4),
                Some(4),
                None,
            ),
        );
        for i in 0..4u32 {
            insert(
                &mut db,
                card(
                    86_000 + i,
                    &format!("TEST_SB_{}", i),
                    &format!("备牌卡 {}", i),
                    i as i32,
                    "MAGE",
                    "COMMON",
                    "SPELL",
                    "CORE",
                    true,
                    None,
                    None,
                    None,
                ),
            );
        }
        // 30-card wild deck: 13 filler pairs (26) + 2 filler singles? Simpler:
        // 14 filler pairs (28) + ETC + Zilliax = 30.
        let mut cards: Vec<DeckCardEntry> = wild_cards[..14].iter().map(|c| main(c.dbf_id, 2)).collect();
        cards.push(main(90749, 1));
        cards.push(main(102983, 1));
        cards.push(sb(86_000, 1, 90749));
        cards.push(sb(86_001, 1, 90749));
        cards.push(sb(86_002, 1, 90749));
        cards.push(sb(104944, 1, 102983));
        cards.push(sb(104945, 1, 102983));
        let validated = validate_built_deck(&db, "MAGE", 1, &cards);
        assert!(validated.is_valid(), "issues: {:?}", validated.issues);
        assert_eq!(validated.total_cards, 30);
        let built = encode_validated_deck("野性混搭", &validated, &db).unwrap();
        let decoded = crate::deck_code::decode_deck_string(&built.deck_code).unwrap();
        assert_eq!(decoded.format, 1);
        // 1 de-duplicated main entry per distinct card (30 cards across 16 distinct dbfIds).
        let main_total: u32 = decoded
            .cards
            .iter()
            .filter(|c| c.sideboard_owner.is_none())
            .map(|c| c.count)
            .sum();
        assert_eq!(main_total, 30);
        assert_eq!(
            decoded.cards.iter().filter(|c| c.sideboard_owner == Some(90749)).count(),
            3
        );
        assert_eq!(
            decoded.cards.iter().filter(|c| c.sideboard_owner == Some(102983)).count(),
            2
        );
        assert!(built.deck_text.contains("# 乐队备牌"));
        assert!(built.deck_text.contains("# 奇利亚斯模块"));
    }

    #[test]
    fn test_builtin_seed_exposes_representative_fabled_packages() {
        let seed = CardDb::new(PathBuf::new(), "zhCN");
        let meta = build_deck_builder_meta(&seed);
        assert_eq!(meta.fabled_packages.len(), 2, "seed carries ordinary + Rafaam packages");
        let paladin = meta
            .fabled_packages
            .iter()
            .find(|p| p.main_card_id == "TIME_009")
            .expect("TIME_009 package");
        assert_eq!(paladin.main_dbf_id, 119918);
        assert_eq!(paladin.companions.len(), 2);
        assert_eq!(paladin.deck_size_override, None);
        assert!(paladin.companions.iter().all(|c| !c.collectible));
        let rafaam = meta
            .fabled_packages
            .iter()
            .find(|p| p.main_card_id == "TIME_005")
            .expect("TIME_005 package");
        assert_eq!(rafaam.main_dbf_id, 119432);
        assert_eq!(rafaam.companions.len(), 9);
        assert_eq!(rafaam.deck_size_override, Some(40));
    }

    #[test]
    fn test_fabled_three_card_package_validates_encodes_and_roundtrips() {
        let mut db = test_db();
        let mut cards = insert_filler_with_class(&mut db, 90_000, "PALADIN");
        cards[0].count = 1;
        cards[1].count = 1;
        cards[2].count = 1; // 27 filler cards
        cards.push(main(119918, 1));
        cards.push(main(119919, 1));
        cards.push(main(119920, 1));
        assert_eq!(cards.iter().map(|c| c.count).sum::<u32>(), 30);
        let validated = validate_built_deck(&db, "PALADIN", 2, &cards);
        assert!(validated.is_valid(), "issues: {:?}", validated.issues);
        assert_eq!(validated.total_cards, 30);
        let built = encode_validated_deck("奇闻骑", &validated, &db).unwrap();
        let decoded = crate::deck_code::decode_deck_string(&built.deck_code).unwrap();
        assert_eq!(decoded.cards.iter().map(|c| c.count).sum::<u32>(), 30);
        for id in [119918u32, 119919, 119920] {
            assert_eq!(
                decoded.cards.iter().find(|c| c.dbf_id == id).map(|c| c.count),
                Some(1),
                "dbf {} must roundtrip count 1",
                id
            );
        }

        // Missing companion -> incomplete package issue.
        let incomplete: Vec<DeckCardEntry> =
            cards.iter().filter(|c| c.dbf_id != 119919).cloned().collect();
        let inc = validate_built_deck(&db, "PALADIN", 2, &incomplete);
        assert!(inc
            .issues
            .iter()
            .any(|i| i.code == "fabled_package_incomplete" && i.message.contains("侏儒光环")));

        // Companion without its main -> orphan companion issue.
        let orphan: Vec<DeckCardEntry> = cards
            .iter()
            .filter(|c| c.dbf_id != 119918)
            .cloned()
            .collect();
        let orp = validate_built_deck(&db, "PALADIN", 2, &orphan);
        assert_eq!(
            orp.issues
                .iter()
                .filter(|i| i.code == "fabled_orphan_companion")
                .count(),
            2
        );

        // Companion count 2 -> rejected.
        let mut dup = cards.clone();
        dup.push(main(119919, 1));
        let dup_res = validate_built_deck(&db, "PALADIN", 2, &dup);
        assert!(dup_res
            .issues
            .iter()
            .any(|i| i.code == "fabled_companion_count"));
    }

    #[test]
    fn test_fabled_package_rejected_in_etc_sideboard() {
        let mut db = test_db();
        let mut cards = insert_filler_with_class(&mut db, 91_000, "PALADIN");
        cards[0].count = 1;
        cards.push(main(119918, 1));
        cards.push(main(119919, 1));
        cards.push(main(119920, 1)); // 30 main cards
        cards.push(main(90749, 1)); // move one filler off? Make room:
        cards[1].count = 1;
        cards.push(sb(119918, 1, 90749));
        cards.push(sb(119919, 1, 90749));
        cards.push(sb(119920, 1, 90749));
        let validated = validate_built_deck(&db, "PALADIN", 2, &cards);
        assert_eq!(
            validated
                .issues
                .iter()
                .filter(|i| i.code == "fabled_in_sideboard")
                .count(),
            3
        );
        assert!(validated
            .issues
            .iter()
            .all(|i| i.code != "card_not_collectible" || i.dbf_id != Some(119919)));
    }

    #[test]
    fn test_rafaam_fabled_package_deck_size_40_and_renathal_coexistence() {
        let mut db = test_db();
        let filler = insert_filler_with_class(&mut db, 92_000, "WARLOCK");
        let rafaam_companions = [119433u32, 119434, 119441, 119443, 119444, 119445, 119446, 119447, 119450];
        let mut rafaam_cards: Vec<DeckCardEntry> = filler.clone();
        rafaam_cards.push(main(119432, 1));
        for dbf in rafaam_companions {
            rafaam_cards.push(main(dbf, 1));
        }
        assert_eq!(
            rafaam_cards.iter().map(|c| c.count).sum::<u32>(),
            40
        );
        let valid = validate_built_deck(&db, "WARLOCK", 2, &rafaam_cards);
        assert!(valid.is_valid(), "issues: {:?}", valid.issues);
        assert_eq!(valid.total_cards, 40);
        let built = encode_validated_deck("拉法姆术", &valid, &db).unwrap();
        let decoded = crate::deck_code::decode_deck_string(&built.deck_code).unwrap();
        assert_eq!(decoded.cards.iter().map(|c| c.count).sum::<u32>(), 40);
        assert!(decoded.cards.iter().any(|c| c.dbf_id == 119432 && c.count == 1));

        // Under 40 -> message mentions 40.
        let mut under = rafaam_cards.clone();
        under[0].count = 1; // 39
        let under_res = validate_built_deck(&db, "WARLOCK", 2, &under);
        assert!(under_res
            .issues
            .iter()
            .any(|i| i.code == "deck_size_under" && i.message.contains("39 / 40")));

        // Over 40 -> explicit Rafaam override message.
        let mut over = rafaam_cards.clone();
        insert(
            &mut db,
            card(
                92_900,
                "TEST_OVER_ONE",
                "超张卡",
                1,
                "WARLOCK",
                "COMMON",
                "SPELL",
                "CORE",
                true,
                None,
                None,
                None,
            ),
        );
        over.push(main(92_900, 1));
        let over_res = validate_built_deck(&db, "WARLOCK", 2, &over);
        assert!(over_res
            .issues
            .iter()
            .any(|i| i.code == "deck_size_over" && i.message.contains("41 / 40") && i.message.contains("奇闻组合要求 40 张")));

        // Renathal + Rafaam together -> still target 40 (max of both effects), valid at exactly 40.
        let mut both: Vec<DeckCardEntry> = filler.clone();
        both[0].count = 1; // 29 fillers
        both.push(main(79767, 1)); // Renathal
        both.push(main(119432, 1));
        for dbf in rafaam_companions {
            both.push(main(dbf, 1));
        }
        assert_eq!(both.iter().map(|c| c.count).sum::<u32>(), 40);
        let both_res = validate_built_deck(&db, "WARLOCK", 1, &both);
        assert!(both_res.is_valid(), "issues: {:?}", both_res.issues);
        assert!(both_res.has_renathal);

        // Two different Fabled mains in one deck -> rejected.
        let mut two_mains = rafaam_cards.clone();
        two_mains.push(main(119918, 1));
        two_mains.push(main(119919, 1));
        two_mains.push(main(119920, 1));
        let multi = validate_built_deck(&db, "WARLOCK", 1, &two_mains);
        assert!(multi
            .issues
            .iter()
            .any(|i| i.code == "fabled_multiple_mains"));
    }

    #[test]
    fn test_canonical_card_key_reprint_rules_and_zero_false_merges() {
        assert_eq!(
            canonical_card_key("EX1_012", "血法师萨尔诺斯"),
            canonical_card_key("CORE_EX1_012", "血法师萨尔诺斯")
        );
        assert_eq!(
            canonical_card_key("Core_CS2_200", "石拳食人魔"),
            canonical_card_key("CS2_200", "石拳食人魔")
        );
        assert_eq!(
            canonical_card_key("CORE_EDR_004_2026", "迅猛龙先锋"),
            canonical_card_key("CORE_EDR_004", "迅猛龙先锋")
        );
        // Different cards that share a stripped ID prefix must NOT be merged.
        assert_ne!(
            canonical_card_key("CORE_EDR_001", "呓语魔橱"),
            canonical_card_key("EDR_001", "满怀希望的树妖")
        );
        // WON_ reprints have unrelated IDs and must not be merged by name alone.
        assert_ne!(
            canonical_card_key("WON_341", "炎枪术"),
            canonical_card_key("AT_001", "炎枪术")
        );
        assert_eq!(canonical_card_key("EX1_012", "血法师萨尔诺斯"), "EX1_012|血法师萨尔诺斯");
        assert_eq!(canonical_card_key("DBF_12345", "ignored"), "DBF_12345");
    }

    #[test]
    fn test_main_and_etc_share_copy_limit_and_etcs_sideboard_dedupes_reprints() {
        let mut db = test_db();
        for i in 0..3u32 {
            insert(
                &mut db,
                card(
                    98_100 + i,
                    &format!("TEST_SB_{}", i),
                    &format!("备牌测试 {}", i),
                    1,
                    "MAGE",
                    "COMMON",
                    "SPELL",
                    "CORE",
                    true,
                    None,
                    None,
                    None,
                ),
            );
        }
        insert(
            &mut db,
            card(
                98_001,
                "EX1_999",
                "重印测试卡",
                2,
                "MAGE",
                "COMMON",
                "SPELL",
                "CORE",
                true,
                None,
                None,
                None,
            ),
        );
        insert(
            &mut db,
            card(
                98_002,
                "CORE_EX1_999",
                "重印测试卡",
                2,
                "MAGE",
                "COMMON",
                "SPELL",
                "CORE",
                true,
                None,
                None,
                None,
            ),
        );
        let filler = insert_filler(&mut db, 97_000);
        // Base 30-card deck with ETC + room for test cards:
        // 13 filler pairs (26) + 1 filler single + ETC (1) + needed filler[14] singles + main_entries = 30.
        let base = |main_entries: Vec<DeckCardEntry>, sb_cards: &[u32]| -> Vec<DeckCardEntry> {
            let mut cards: Vec<DeckCardEntry> = filler[..13].iter().map(|c| main(c.dbf_id, 2)).collect();
            cards.push(main(filler[13].dbf_id, 1));
            cards.push(main(90749, 1)); // ETC
            let main_added: u32 = main_entries.iter().map(|c| c.count).sum();
            let filler_extra = 30u32.saturating_sub(28 + main_added);
            if filler_extra > 0 {
                cards.push(main(filler[14].dbf_id, filler_extra.min(2)));
            }
            cards.extend(main_entries);
            for dbf in sb_cards {
                cards.push(sb(*dbf, 1, 90749));
            }
            cards
        };

        // Non-legendary main 2 + ETC 1 -> rejected (combined 3 > 2).
        let deck = base(vec![main(98_001, 2)], &[98_001, 98_100, 98_101]);
        assert_eq!(deck.iter().filter(|c| c.sideboard_owner.is_none()).map(|c| c.count).sum::<u32>(), 30);
        let bad = validate_built_deck(&db, "MAGE", 2, &deck);
        assert!(bad
            .issues
            .iter()
            .any(|i| i.code == "card_copy_limit_combined"));
        assert!(!bad.is_valid());

        // Non-legendary main 1 + ETC 1 -> allowed (combined 2 <= 2).
        let ok_deck = base(vec![main(98_001, 1)], &[98_001, 98_100, 98_101]);
        assert_eq!(ok_deck.iter().filter(|c| c.sideboard_owner.is_none()).map(|c| c.count).sum::<u32>(), 30);
        let ok = validate_built_deck(&db, "MAGE", 2, &ok_deck);
        assert!(ok.is_valid(), "issues: {:?}", ok.issues);

        // Legendary main 1 + same legendary in ETC (reprint pair CORE/EX1_012) -> rejected.
        insert(
            &mut db,
            card(
                749,
                "EX1_012",
                "血法师萨尔诺斯",
                2,
                "NEUTRAL",
                "LEGENDARY",
                "MINION",
                "CORE",
                true,
                Some(1),
                Some(1),
                None,
            ),
        );
        // 69620 CORE_EX1_012 血法师萨尔诺斯 already exists in builtin seed.
        let legend_deck = base(vec![main(749, 1)], &[69_620, 98_100, 98_101]);
        assert_eq!(legend_deck.iter().filter(|c| c.sideboard_owner.is_none()).map(|c| c.count).sum::<u32>(), 30);
        let legend_res = validate_built_deck(&db, "MAGE", 2, &legend_deck);
        assert!(legend_res
            .issues
            .iter()
            .any(|i| i.code == "card_copy_limit_combined"));

        // ETC sideboard internal duplicate across reprints -> rejected.
        let dup_sb = base(vec![], &[98_001, 98_002, 98_100]);
        assert_eq!(dup_sb.iter().filter(|c| c.sideboard_owner.is_none()).map(|c| c.count).sum::<u32>(), 30);
        let dup_res = validate_built_deck(&db, "MAGE", 2, &dup_sb);
        assert!(dup_res
            .issues
            .iter()
            .any(|i| i.code == "etc_sideboard_duplicate"));
    }

    #[test]
    fn test_reprint_copy_limits_and_original_dbf_ids_roundtrip() {
        let mut db = test_db();
        insert(
            &mut db,
            card(
                98_001,
                "EX1_999",
                "重印测试卡",
                2,
                "MAGE",
                "COMMON",
                "SPELL",
                "CORE",
                true,
                None,
                None,
                None,
            ),
        );
        insert(
            &mut db,
            card(
                98_002,
                "CORE_EX1_999",
                "重印测试卡",
                2,
                "MAGE",
                "COMMON",
                "SPELL",
                "CORE",
                true,
                None,
                None,
                None,
            ),
        );
        let filler = insert_filler(&mut db, 96_000);
        // 14 filler pairs (28) + 1 original + 1 CORE reprint = 30 -> valid, 2 total copies.
        let mut valid_cards: Vec<DeckCardEntry> = filler[..14].iter().map(|c| main(c.dbf_id, 2)).collect();
        valid_cards.push(main(98_001, 1));
        valid_cards.push(main(98_002, 1));
        let valid = validate_built_deck(&db, "MAGE", 2, &valid_cards);
        assert!(valid.is_valid(), "issues: {:?}", valid.issues);
        let built = encode_validated_deck("重印测试", &valid, &db).unwrap();
        let decoded = crate::deck_code::decode_deck_string(&built.deck_code).unwrap();
        assert_eq!(
            decoded.cards.iter().find(|c| c.dbf_id == 98_001).map(|c| c.count),
            Some(1)
        );
        assert_eq!(
            decoded.cards.iter().find(|c| c.dbf_id == 98_002).map(|c| c.count),
            Some(1)
        );
        assert_eq!(decoded.cards.iter().map(|c| c.count).sum::<u32>(), 30);

        // 2 copies of original + 1 CORE reprint = 3 > 2 -> rejected, original dbf entries intact.
        let mut over_cards: Vec<DeckCardEntry> = filler[..13].iter().map(|c| main(c.dbf_id, 2)).collect();
        over_cards.push(main(filler[13].dbf_id, 1));
        over_cards.push(main(98_001, 2));
        over_cards.push(main(98_002, 1));
        assert_eq!(over_cards.iter().map(|c| c.count).sum::<u32>(), 30);
        let over = validate_built_deck(&db, "MAGE", 2, &over_cards);
        assert!(over
            .issues
            .iter()
            .any(|i| i.code == "card_copy_limit_combined"));
        // Original entries keep their own dbf ids/counts (not rewritten to a canonical dbf).
        let normalized_over: Vec<u32> = over
            .cards
            .iter()
            .filter(|c| c.dbf_id == 98_001 || c.dbf_id == 98_002)
            .map(|c| c.dbf_id)
            .collect();
        assert_eq!(normalized_over, vec![98_001, 98_002]);

        // Both legendaries EX1_012 + CORE_EX1_012 in main -> combined 2 > 1 rejected.
        insert(
            &mut db,
            card(
                749,
                "EX1_012",
                "血法师萨尔诺斯",
                2,
                "NEUTRAL",
                "LEGENDARY",
                "MINION",
                "CORE",
                true,
                Some(1),
                Some(1),
                None,
            ),
        );
        let mut legend_two: Vec<DeckCardEntry> = filler[..14].iter().map(|c| main(c.dbf_id, 2)).collect();
        legend_two.push(main(749, 1));
        legend_two.push(main(69_620, 1));
        let legend_res = validate_built_deck(&db, "MAGE", 2, &legend_two);
        assert!(legend_res
            .issues
            .iter()
            .any(|i| i.code == "card_copy_limit_combined"));
    }

    #[test]
    fn test_cascade_remove_sideboards_and_strip_orphans() {
        let mut cards = vec![
            main(90749, 1),
            main(315, 2),
            sb(113, 1, 90749),
            sb(662, 1, 90749),
            sb(555, 1, 90749),
        ];
        cascade_remove_sideboards(&mut cards, 90749);
        assert_eq!(cards.len(), 2);
        assert!(cards.iter().all(|c| c.sideboard_owner.is_none()));

        // Removing the owner entry entirely leaves orphan sideboards which must be stripped.
        let with_orphan = vec![
            main(315, 2),
            sb(113, 1, 90749),
            sb(104944, 1, 102983),
        ];
        let stripped = strip_orphan_sideboards(&with_orphan);
        assert_eq!(stripped, vec![main(315, 2)]);
    }

    #[test]
    fn test_save_built_deck_preserves_hsguru_bindings_when_build_unchanged() {
        let storage = Storage::open_in_memory().unwrap();
        let mut gs = GameState::default();
        let original = Deck {
            id: "deck-meta".to_string(),
            name: "原卡组".to_string(),
            hero_class: "MAGE".to_string(),
            format: 2,
            deck_code: "AAE_OLD".to_string(),
            cards: vec![main(315, 2)],
            created_at: 10,
            updated_at: 10,
            hsguru_deck_id: Some("hs-42".to_string()),
            hsguru_archetype: Some("Tempo Mage".to_string()),
        };
        storage.upsert_deck(&original).unwrap();
        gs.set_active_deck(Some(original.clone()));

        // Rename only: build signature unchanged -> HSGuru bindings retained everywhere.
        let (saved, active_updated) = save_built_deck_in_storage(
            &storage,
            &mut gs,
            Some("deck-meta"),
            "改名卡组",
            "MAGE",
            2,
            vec![main(315, 2)],
            "AAE_RENAMED",
            500,
        )
        .unwrap();
        assert!(active_updated);
        assert_eq!(saved.name, "改名卡组");
        assert_eq!(saved.hsguru_deck_id.as_deref(), Some("hs-42"));
        assert_eq!(saved.hsguru_archetype.as_deref(), Some("Tempo Mage"));
        let active = gs.active_deck.as_ref().unwrap();
        assert_eq!(active.name, "改名卡组");
        assert_eq!(active.hsguru_deck_id.as_deref(), Some("hs-42"));
        assert_eq!(active.hsguru_archetype.as_deref(), Some("Tempo Mage"));
        let stored = storage.get_deck("deck-meta").unwrap().unwrap();
        assert_eq!(stored.hsguru_deck_id.as_deref(), Some("hs-42"));
        assert_eq!(stored.hsguru_archetype.as_deref(), Some("Tempo Mage"));

        // Changing the build drops the stale HSGuru bindings in DB and memory alike.
        let (changed, _) = save_built_deck_in_storage(
            &storage,
            &mut gs,
            Some("deck-meta"),
            "改卡组",
            "MAGE",
            2,
            vec![main(315, 1), main(662, 1)],
            "AAE_CHANGED",
            600,
        )
        .unwrap();
        assert_eq!(changed.hsguru_deck_id, None);
        assert_eq!(changed.hsguru_archetype, None);
        assert_eq!(
            gs.active_deck.as_ref().unwrap().hsguru_deck_id,
            None
        );
    }

    #[test]
    fn test_save_built_deck_guards_in_game_active_and_syncs_active_deck() {
        let storage = Storage::open_in_memory().unwrap();
        let mut gs = GameState::default();
        let original = Deck {
            id: "deck-1".to_string(),
            name: "旧卡组".to_string(),
            hero_class: "MAGE".to_string(),
            format: 2,
            deck_code: "AAE_OLD".to_string(),
            cards: vec![main(315, 2)],
            created_at: 100,
            updated_at: 100,
            hsguru_deck_id: Some("hsguru-1".to_string()),
            hsguru_archetype: Some("Big Spell Mage".to_string()),
        };
        storage.upsert_deck(&original).unwrap();
        gs.set_active_deck(Some(original.clone()));
        gs.in_game = true;

        // In-game overwrite of the tracked active deck is rejected.
        let err = save_built_deck_in_storage(
            &storage,
            &mut gs,
            Some("deck-1"),
            "新名",
            "MAGE",
            2,
            vec![main(315, 2)],
            "AAE_NEW",
            200,
        )
        .unwrap_err();
        assert!(err.contains("对局进行中不可修改当前正在追踪的卡组"));
        assert_eq!(storage.get_deck("deck-1").unwrap().unwrap().name, "旧卡组");

        // Saving as new deck while in game is allowed and does not touch active deck.
        let (created, active_updated) = save_built_deck_in_storage(
            &storage,
            &mut gs,
            None,
            "新卡组",
            "MAGE",
            2,
            vec![main(315, 2)],
            "AAE_CREATED",
            150,
        )
        .unwrap();
        assert!(!active_updated);
        assert_ne!(created.id, "deck-1");
        assert_eq!(gs.active_deck.as_ref().unwrap().id, "deck-1");

        // Updating a non-active deck while in game is allowed.
        gs.in_game = false;
        let (saved, active_updated) = save_built_deck_in_storage(
            &storage,
            &mut gs,
            Some("deck-1"),
            "改名后",
            "MAGE",
            2,
            vec![main(315, 2)],
            "AAE_NEW",
            300,
        )
        .unwrap();
        assert_eq!(saved.created_at, 100);
        assert_eq!(saved.updated_at, 300);
        assert_eq!(saved.name, "改名后");
        assert_eq!(saved.deck_code, "AAE_NEW");
        assert!(active_updated, "active deck must sync when updated outside game");
        assert_eq!(gs.active_deck.as_ref().unwrap().name, "改名后");
        assert_eq!(gs.active_deck.as_ref().unwrap().deck_code, "AAE_NEW");
        // Same-build rename keeps HSGuru bindings via upsert_deck.
        let reloaded = storage.get_deck("deck-1").unwrap().unwrap();
        assert_eq!(reloaded.hsguru_deck_id.as_deref(), Some("hsguru-1"));
        assert_eq!(reloaded.hsguru_archetype.as_deref(), Some("Big Spell Mage"));
        // In-memory active deck must match SQLite (not lose preserved bindings).
        assert_eq!(
            gs.active_deck.as_ref().unwrap().hsguru_deck_id.as_deref(),
            Some("hsguru-1")
        );
        assert_eq!(
            gs.active_deck.as_ref().unwrap().hsguru_archetype.as_deref(),
            Some("Big Spell Mage")
        );
        assert_eq!(saved.hsguru_deck_id.as_deref(), Some("hsguru-1"));
        assert_eq!(saved.hsguru_archetype.as_deref(), Some("Big Spell Mage"));

        // Unknown deck_id rejected.
        let missing = save_built_deck_in_storage(
            &storage,
            &mut gs,
            Some("nope"),
            "x",
            "MAGE",
            2,
            vec![],
            "AAE",
            400,
        )
        .unwrap_err();
        assert!(missing.contains("卡组不存在"));
    }

    #[test]
    fn beatrix_validation_mutual_exclusion_cost_type_skin_guard_and_meta() {
        let mut db = test_db();
        let beatrix = card(
            BEATRIX_DBF_ID,
            "JAIL_397",
            "指挥官碧阿崔克丝",
            4,
            "PALADIN",
            "LEGENDARY",
            "MINION",
            "ESCAPEFROM_VIOLET_HOLD",
            true,
            Some(3),
            Some(5),
            None,
        );
        let skin1 = card(
            200001,
            "HERO_04bq",
            "高阶指挥官碧阿崔克丝",
            0,
            "PALADIN",
            "FREE",
            "HERO",
            "HERO_SKINS",
            false,
            None,
            None,
            None,
        );
        let skin2 = card(
            200002,
            "HERO_04bw",
            "符文之缚碧阿崔克丝",
            0,
            "PALADIN",
            "FREE",
            "HERO",
            "HERO_SKINS",
            false,
            None,
            None,
            None,
        );
        let valid_2_minion = card(
            126618,
            "JAIL_394",
            "血色斗士",
            2,
            "PALADIN",
            "RARE",
            "MINION",
            "ESCAPEFROM_VIOLET_HOLD",
            true,
            Some(3),
            Some(2),
            None,
        );
        let valid_2_reprint = card(
            226618,
            "CORE_JAIL_394",
            "血色斗士",
            2,
            "PALADIN",
            "RARE",
            "MINION",
            "CORE",
            true,
            Some(3),
            Some(2),
            None,
        );
        let bad_3_minion = card(
            200010,
            "BAD_3_MINION",
            "三费随从",
            3,
            "PALADIN",
            "COMMON",
            "MINION",
            "CORE",
            true,
            Some(3),
            Some(3),
            None,
        );
        let bad_2_spell = card(
            200011,
            "BAD_2_SPELL",
            "二费法术",
            2,
            "PALADIN",
            "COMMON",
            "SPELL",
            "CORE",
            true,
            None,
            None,
            None,
        );
        for c in [
            &beatrix,
            &skin1,
            &skin2,
            &valid_2_minion,
            &valid_2_reprint,
            &bad_3_minion,
            &bad_2_spell,
        ] {
            db.insert_card_for_test(c.clone());
        }

        // Hero skin anti-false-positive guard.
        assert!(is_beatrix_info(&beatrix));
        assert!(is_sideboard_owner_card(&beatrix));
        assert!(!is_beatrix_info(&skin1));
        assert!(!is_beatrix_info(&skin2));
        assert!(!is_sideboard_owner_card(&skin1));
        assert!(!is_sideboard_owner_card(&skin2));

        // Meta exposes Beatrix constants.
        let meta = build_deck_builder_meta(&db);
        assert_eq!(meta.beatrix_card_id, "JAIL_397");
        assert_eq!(meta.beatrix_dbf_id, 126621);
        assert_eq!(meta.max_beatrix_sideboard, 1);

        // 29 filler cards + Beatrix = 30 main cards; Beatrix sideboard does not count toward 30.
        let mut base_cards = vec![DeckCardEntry {
            dbf_id: BEATRIX_DBF_ID,
            count: 1,
            sideboard_owner: None,
        }];
        for i in 0..14u32 {
            let f = card(
                210000 + i,
                &format!("PAL_FILL_{i}"),
                &format!("填充{i}"),
                2,
                "PALADIN",
                "COMMON",
                "MINION",
                "CORE",
                true,
                Some(2),
                Some(2),
                None,
            );
            db.insert_card_for_test(f);
            base_cards.push(DeckCardEntry {
                dbf_id: 210000 + i,
                count: 2,
                sideboard_owner: None,
            });
        }
        let filler_one = card(
            210099,
            "PAL_FILL_SINGLE",
            "单张填充",
            1,
            "PALADIN",
            "COMMON",
            "MINION",
            "CORE",
            true,
            Some(1),
            Some(1),
            None,
        );
        db.insert_card_for_test(filler_one);
        base_cards.push(DeckCardEntry {
            dbf_id: 210099,
            count: 1,
            sideboard_owner: None,
        });

        // 1. Valid Beatrix deck passes and encodes/decodes cleanly.
        let mut valid_cards = base_cards.clone();
        valid_cards.push(DeckCardEntry {
            dbf_id: 126618,
            count: 1,
            sideboard_owner: Some(BEATRIX_DBF_ID),
        });
        let ok = validate_built_deck(&db, "PALADIN", 2, &valid_cards);
        assert!(ok.is_valid(), "expected valid deck, got: {:?}", ok.issues);
        assert_eq!(ok.total_cards, 30);
        let built = encode_validated_deck("碧阿崔克丝圣骑", &ok, &db).unwrap();
        assert!(built.deck_text.contains("# 内置随从（指挥官碧阿崔克丝）"));
        let decoded = crate::deck_code::decode_deck_string(&built.deck_code).unwrap();
        assert_eq!(
            decoded
                .cards
                .iter()
                .filter(|c| c.sideboard_owner == Some(BEATRIX_DBF_ID))
                .count(),
            1
        );

        // 2. Missing sideboard rejected.
        let missing_sb = validate_built_deck(&db, "PALADIN", 2, &base_cards);
        assert!(missing_sb.issues.iter().any(|i| i.code == "beatrix_sideboard_size"));

        // 3. Orphan sideboard rejected.
        let orphan = vec![DeckCardEntry {
            dbf_id: 126618,
            count: 1,
            sideboard_owner: Some(BEATRIX_DBF_ID),
        }];
        let orphan_res = validate_built_deck(&db, "PALADIN", 2, &orphan);
        assert!(orphan_res.issues.iter().any(|i| i.code == "orphan_sideboard"));

        // 4. Non-2-cost minion rejected.
        let mut bad_cost = base_cards.clone();
        bad_cost.push(DeckCardEntry {
            dbf_id: 200010,
            count: 1,
            sideboard_owner: Some(BEATRIX_DBF_ID),
        });
        let bad_cost_res = validate_built_deck(&db, "PALADIN", 2, &bad_cost);
        assert!(bad_cost_res.issues.iter().any(|i| i.code == "beatrix_invalid_cost"));

        // 5. 2-cost spell rejected.
        let mut bad_type = base_cards.clone();
        bad_type.push(DeckCardEntry {
            dbf_id: 200011,
            count: 1,
            sideboard_owner: Some(BEATRIX_DBF_ID),
        });
        let bad_type_res = validate_built_deck(&db, "PALADIN", 2, &bad_type);
        assert!(bad_type_res.issues.iter().any(|i| i.code == "beatrix_not_minion"));

        // 6. Mainboard mutual exclusion (direct + CORE_ reprint) rejected.
        let mut conflict = base_cards.clone();
        conflict.pop(); // replace filler_one with reprint of sideboard card
        conflict.push(DeckCardEntry {
            dbf_id: 226618,
            count: 1,
            sideboard_owner: None,
        });
        conflict.push(DeckCardEntry {
            dbf_id: 126618,
            count: 1,
            sideboard_owner: Some(BEATRIX_DBF_ID),
        });
        let conflict_res = validate_built_deck(&db, "PALADIN", 2, &conflict);
        assert!(
            conflict_res
                .issues
                .iter()
                .any(|i| i.code == "beatrix_main_conflict"
                    && i.message.contains("已放入指挥官碧阿崔克丝的「血色斗士」不能再加入主牌库")),
            "expected beatrix_main_conflict, got: {:?}",
            conflict_res.issues
        );

        // 7. Official standard Beatrix deck code decodes cleanly and roundtrips losslessly.
        let official_code = "AAECAZ73BwTw/gbGrwflwQed3QcNnJ8EyaAEu48HupYHvrIHwbIHg8IH5sUH3NUHmd0Hm90HvN0H1+IHAAEBmt0Hnd0HAAA=";
        let decoded_official = crate::deck_code::decode_deck_string(official_code).unwrap();
        assert_eq!(crate::deck_code::encode_deck_string(&decoded_official), official_code);
        assert!(decoded_official
            .cards
            .iter()
            .any(|c| c.dbf_id == BEATRIX_DBF_ID && c.sideboard_owner.is_none()));
        assert!(decoded_official
            .cards
            .iter()
            .any(|c| c.dbf_id == 126618 && c.sideboard_owner == Some(BEATRIX_DBF_ID)));
    }
}
