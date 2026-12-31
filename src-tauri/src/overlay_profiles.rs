//! Only overlay presentation is portable between profiles. Never capture account,
//! recording, window interaction, or deck tracking settings here.
use crate::models::{AppSettings, OverlayLayout};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayProfile {
    name: String,
    overlay_theme: String,
    overlay_scale: f64,
    overlay_opacity: f64,
    overlay_blur: f64,
    layout: OverlayLayout,
    show_opponent_hand_details: bool,
    show_graveyard_tab: bool,
    show_deck_order: bool,
    show_highlander_alert: bool,
    show_counters: bool,
    show_discover_pool: bool,
    show_related_cards: bool,
    show_mulligan_guide: bool,
    #[serde(default)]
    stream_overlay_enabled: Option<bool>,
    #[serde(default)]
    overlay_auto_scale: Option<bool>,
}

impl OverlayProfile {
    fn capture(name: String, settings: &AppSettings) -> Self {
        Self {
            name,
            overlay_theme: settings.overlay_theme.clone(),
            overlay_scale: settings.overlay_scale,
            overlay_opacity: settings.overlay_opacity,
            overlay_blur: settings.overlay_blur,
            layout: settings.layout.clone(),
            show_opponent_hand_details: settings.show_opponent_hand_details,
            show_graveyard_tab: settings.show_graveyard_tab,
            show_deck_order: settings.show_deck_order,
            show_highlander_alert: settings.show_highlander_alert,
            show_counters: settings.show_counters,
            show_discover_pool: settings.show_discover_pool,
            show_related_cards: settings.show_related_cards,
            show_mulligan_guide: settings.show_mulligan_guide,
            stream_overlay_enabled: Some(settings.stream_overlay_enabled),
            overlay_auto_scale: Some(settings.overlay_auto_scale),
        }
    }

    fn restore(self, settings: &mut AppSettings) {
        settings.overlay_theme = self.overlay_theme;
        settings.overlay_scale = self.overlay_scale;
        settings.overlay_opacity = self.overlay_opacity;
        settings.overlay_blur = self.overlay_blur;
        settings.layout = self.layout;
        settings.show_opponent_hand_details = self.show_opponent_hand_details;
        settings.show_graveyard_tab = self.show_graveyard_tab;
        settings.show_deck_order = self.show_deck_order;
        settings.show_highlander_alert = self.show_highlander_alert;
        settings.show_counters = self.show_counters;
        settings.show_discover_pool = self.show_discover_pool;
        settings.show_related_cards = self.show_related_cards;
        settings.show_mulligan_guide = self.show_mulligan_guide;
        if let Some(enabled) = self.stream_overlay_enabled {
            settings.stream_overlay_enabled = enabled;
        }
        if let Some(auto_scale) = self.overlay_auto_scale {
            settings.overlay_auto_scale = auto_scale;
        }
        // Invalidate pending drag writes from the previous layout, even across windows.
        settings.layout_epoch = settings.layout_epoch.saturating_add(1);
    }
}

pub(crate) fn update(settings: &mut AppSettings, action: &str, name: &str) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 32 || name.chars().any(char::is_control) {
        return Err("方案名称需为 1 到 32 个可见字符".into());
    }
    let index = settings
        .overlay_profiles
        .iter()
        .position(|p| p.name == name);
    match (action, index) {
        ("save", None) => {
            let profile = OverlayProfile::capture(name.into(), settings);
            settings.overlay_profiles.push(profile);
        }
        ("save", Some(_)) => return Err("方案已存在，请更换名称或选择覆盖".into()),
        ("replace", Some(i)) => {
            settings.overlay_profiles[i] = OverlayProfile::capture(name.into(), settings)
        }
        ("apply", Some(i)) => settings.overlay_profiles[i].clone().restore(settings),
        ("delete", Some(i)) => {
            settings.overlay_profiles.remove(i);
        }
        ("replace" | "apply" | "delete", None) => return Err("未找到该浮窗方案".into()),
        _ => return Err("未知的方案操作".into()),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::Storage;

    #[test]
    fn persistent_profiles_only_restore_display_fields() {
        let db = Storage::open_in_memory().unwrap();
        let mut prefs = AppSettings::default();
        prefs.layout.turn_timer.x = 192.0;
        prefs.overlay_scale = 1.25;
        prefs.overlay_theme = "light".into();
        prefs.show_counters = false;
        prefs.stream_overlay_enabled = true;
        update(&mut prefs, "save", "  双屏  ").unwrap();
        prefs.stream_overlay_enabled = false;
        prefs.layout.turn_timer.x = 401.0;
        prefs.overlay_scale = 0.9;
        prefs.overlay_theme = "dark".into();
        prefs.show_counters = true;
        prefs.overlay_locked = false;
        prefs.recording_enabled = true;
        prefs.active_deck_id = Some("selected".into());
        prefs.favorite_deck_ids = vec!["selected".into()];
        db.save_settings(&prefs).unwrap();
        let mut reloaded = db.load_settings();
        update(&mut reloaded, "apply", "双屏").unwrap();
        assert_eq!(reloaded.layout_epoch, 1);
        assert_eq!(reloaded.layout.turn_timer.x, 192.0);
        assert_eq!(reloaded.overlay_scale, 1.25);
        assert_eq!(reloaded.overlay_theme, "light");
        assert!(!reloaded.show_counters && !reloaded.overlay_locked && reloaded.recording_enabled);
        assert!(reloaded.stream_overlay_enabled);
        assert!(reloaded.overlay_auto_scale);
        assert_eq!(reloaded.active_deck_id.as_deref(), Some("selected"));
        assert_eq!(reloaded.favorite_deck_ids, ["selected"]);
    }

    #[test]
    fn overwrite_is_explicit_and_deletion_keeps_the_current_layout() {
        let mut prefs = AppSettings::default();
        for name in ["  ", "a\nb", &"字".repeat(33)] {
            assert!(update(&mut prefs, "save", name).is_err());
        }
        update(&mut prefs, "save", "A").unwrap();
        prefs.overlay_blur = 4.0;
        assert!(update(&mut prefs, "save", " A ").is_err());
        update(&mut prefs, "replace", "A").unwrap();
        prefs.overlay_blur = 0.0;
        update(&mut prefs, "apply", "A").unwrap();
        update(&mut prefs, "delete", "A").unwrap();
        assert!(prefs.overlay_profiles.is_empty());
        assert_eq!(prefs.overlay_blur, 4.0);
        assert!(update(&mut prefs, "apply", "A").is_err());
        assert_eq!(prefs.layout_epoch, 1);
    }

    #[test]
    fn old_profiles_without_stream_overlay_flag_do_not_toggle_it() {
        let mut prefs = AppSettings::default();
        prefs.stream_overlay_enabled = true;
        update(&mut prefs, "save", "Legacy").unwrap();
        let mut raw = serde_json::to_value(&prefs.overlay_profiles[0]).unwrap();
        raw.as_object_mut().unwrap().remove("streamOverlayEnabled");
        raw.as_object_mut().unwrap().remove("overlayAutoScale");
        let old_profile: OverlayProfile = serde_json::from_value(raw).unwrap();
        assert!(old_profile.stream_overlay_enabled.is_none());
        assert!(old_profile.overlay_auto_scale.is_none());
        let mut prefs2 = AppSettings::default();
        prefs2.stream_overlay_enabled = true;
        prefs2.overlay_auto_scale = false;
        old_profile.restore(&mut prefs2);
        assert!(prefs2.stream_overlay_enabled);
        assert!(!prefs2.overlay_auto_scale, "legacy profiles must not override the user's current auto-scale toggle");
        assert_eq!(prefs2.layout.live_card.x, 8.0);
        assert_eq!(prefs2.layout.live_card.y, -1.0);
    }

    #[test]
    fn layout_reference_viewport_is_optional_and_old_json_defaults_to_none() {
        let default_layout = OverlayLayout::default();
        assert_eq!(default_layout.reference_width, Some(1920.0));
        assert_eq!(default_layout.reference_height, Some(1080.0));
        let mut raw = serde_json::to_value(AppSettings::default()).unwrap();
        let layout = raw["layout"].as_object_mut().unwrap();
        layout.remove("referenceWidth");
        layout.remove("referenceHeight");
        let parsed: AppSettings = serde_json::from_value(raw).unwrap();
        assert_eq!(parsed.layout.reference_width, None);
        assert_eq!(parsed.layout.reference_height, None);

        let mut prefs = AppSettings::default();
        prefs.layout.reference_width = Some(1600.0);
        prefs.layout.reference_height = Some(900.0);
        let value = serde_json::to_value(&prefs.layout).unwrap();
        assert_eq!(value["referenceWidth"], 1600.0);
        assert_eq!(value["referenceHeight"], 900.0);
        let roundtrip: OverlayLayout = serde_json::from_value(value).unwrap();
        assert_eq!(roundtrip.reference_width, Some(1600.0));
        assert_eq!(roundtrip.reference_height, Some(900.0));
    }

    #[test]
    fn old_layout_json_defaults_live_card_position() {
        let mut raw = serde_json::to_value(AppSettings::default()).unwrap();
        raw["layout"].as_object_mut().unwrap().remove("liveCard");
        let parsed: AppSettings = serde_json::from_value(raw).unwrap();
        assert_eq!(parsed.layout.live_card.x, 8.0);
        assert_eq!(parsed.layout.live_card.y, -1.0);
    }
}
