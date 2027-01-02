use crate::models::DeckCardEntry;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use std::sync::Mutex;
use std::time::Instant;

/// Record a freshly copied deck code so the clipboard watcher does not re-detect
/// a deck code HearthLens itself just put on the clipboard.
pub fn remember_copied_code(
    slot: &Mutex<Option<(String, Instant)>>,
    text: &str,
) -> Option<String> {
    let code = extract_deck_code(text)?;
    *slot.lock().unwrap() = Some((code.clone(), Instant::now()));
    Some(code)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedDeck {
    pub format: u32, // 1 = Wild, 2 = Standard, 3 = Classic, 4 = Twist
    pub heroes: Vec<u32>,
    pub cards: Vec<DeckCardEntry>,
}

fn read_varint(bytes: &[u8], cursor: &mut usize) -> Result<u32, String> {
    let mut result: u32 = 0;
    let mut shift: u32 = 0;
    loop {
        if *cursor >= bytes.len() {
            return Err("Unexpected EOF while reading varint".to_string());
        }
        let byte = bytes[*cursor];
        *cursor += 1;
        let value = (byte & 0x7F) as u32;
        if shift >= 32 {
            return Err("Varint overflow".to_string());
        }
        result |= value << shift;
        if (byte & 0x80) == 0 {
            return Ok(result);
        }
        shift += 7;
    }
}

fn write_varint(out: &mut Vec<u8>, mut value: u32) {
    loop {
        let mut byte = (value & 0x7F) as u8;
        value >>= 7;
        if value != 0 {
            byte |= 0x80;
        }
        out.push(byte);
        if value == 0 {
            break;
        }
    }
}

/// Extract a Hearthstone deck string from raw pasted text (handles `#` comment lines from in-game copy).
pub fn extract_deck_code(input: &str) -> Option<String> {
    for line in input.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        // Official deck codes always start with "AAE" (0x00, 0x01, format) in Base64
        if trimmed.starts_with("AAE") && trimmed.len() >= 16 {
            let candidate = trimmed.split_whitespace().next().unwrap_or(trimmed);
            if decode_deck_string(candidate).is_ok() {
                return Some(candidate.to_string());
            }
        }
    }
    // Fallback: try entire trimmed string
    let trimmed = input.trim();
    if trimmed.starts_with("AAE") && decode_deck_string(trimmed).is_ok() {
        return Some(trimmed.to_string());
    }
    None
}

/// Extract optional deck name from `# ### Deck Name` header lines if pasted from Hearthstone.
pub fn extract_deck_name_from_text(input: &str) -> Option<String> {
    for line in input.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("### ") {
            let name = rest.trim();
            if !name.is_empty() {
                return Some(name.to_string());
            }
        }
    }
    None
}

/// Decode a Hearthstone Deck String (Base64 + VarInt, including Sideboard extension).
pub fn decode_deck_string(code: &str) -> Result<DecodedDeck, String> {
    let cleaned = code.trim();
    let bytes = STANDARD
        .decode(cleaned)
        .map_err(|e| format!("Invalid Base64 deck string: {}", e))?;

    let mut cursor = 0;
    let reserved = read_varint(&bytes, &mut cursor)?;
    if reserved != 0 {
        return Err(format!("Invalid deck string header byte: {}", reserved));
    }

    let version = read_varint(&bytes, &mut cursor)?;
    if version != 1 {
        return Err(format!("Unsupported deck string version: {}", version));
    }

    let format = read_varint(&bytes, &mut cursor)?;
    let num_heroes = read_varint(&bytes, &mut cursor)? as usize;
    let mut heroes = Vec::with_capacity(num_heroes);
    for _ in 0..num_heroes {
        heroes.push(read_varint(&bytes, &mut cursor)?);
    }

    let mut cards: Vec<DeckCardEntry> = Vec::new();

    // 1-copy cards
    let num_single = read_varint(&bytes, &mut cursor)? as usize;
    for _ in 0..num_single {
        let dbf_id = read_varint(&bytes, &mut cursor)?;
        cards.push(DeckCardEntry {
            dbf_id,
            count: 1,
            sideboard_owner: None,
        });
    }

    // 2-copy cards
    let num_double = read_varint(&bytes, &mut cursor)? as usize;
    for _ in 0..num_double {
        let dbf_id = read_varint(&bytes, &mut cursor)?;
        cards.push(DeckCardEntry {
            dbf_id,
            count: 2,
            sideboard_owner: None,
        });
    }

    // n-copy cards
    let num_multi = read_varint(&bytes, &mut cursor)? as usize;
    for _ in 0..num_multi {
        let dbf_id = read_varint(&bytes, &mut cursor)?;
        let count = read_varint(&bytes, &mut cursor)?;
        cards.push(DeckCardEntry {
            dbf_id,
            count,
            sideboard_owner: None,
        });
    }

    // Optional Sideboard section (E.T.C., Zilliax Deluxe 3000, etc.)
    if cursor < bytes.len() {
        let has_sideboard = read_varint(&bytes, &mut cursor)?;
        if has_sideboard == 1 {
            // 1-copy sideboard cards
            if cursor < bytes.len() {
                let sb_single = read_varint(&bytes, &mut cursor)? as usize;
                for _ in 0..sb_single {
                    let dbf_id = read_varint(&bytes, &mut cursor)?;
                    let owner = read_varint(&bytes, &mut cursor)?;
                    cards.push(DeckCardEntry {
                        dbf_id,
                        count: 1,
                        sideboard_owner: Some(owner),
                    });
                }
            }
            // 2-copy sideboard cards
            if cursor < bytes.len() {
                let sb_double = read_varint(&bytes, &mut cursor)? as usize;
                for _ in 0..sb_double {
                    let dbf_id = read_varint(&bytes, &mut cursor)?;
                    let owner = read_varint(&bytes, &mut cursor)?;
                    cards.push(DeckCardEntry {
                        dbf_id,
                        count: 2,
                        sideboard_owner: Some(owner),
                    });
                }
            }
            // n-copy sideboard cards (official deckstring order: dbf_id, count, owner)
            if cursor < bytes.len() {
                let sb_multi = read_varint(&bytes, &mut cursor)? as usize;
                for _ in 0..sb_multi {
                    let dbf_id = read_varint(&bytes, &mut cursor)?;
                    let count = read_varint(&bytes, &mut cursor)?;
                    let owner = read_varint(&bytes, &mut cursor)?;
                    cards.push(DeckCardEntry {
                        dbf_id,
                        count,
                        sideboard_owner: Some(owner),
                    });
                }
            }
        }
    }

    Ok(DecodedDeck {
        format,
        heroes,
        cards,
    })
}

/// Encode a `DecodedDeck` back into an official Hearthstone Deck String.
pub fn encode_deck_string(deck: &DecodedDeck) -> String {
    let mut bytes = Vec::new();
    write_varint(&mut bytes, 0); // reserved
    write_varint(&mut bytes, 1); // version
    write_varint(&mut bytes, deck.format);

    let mut heroes = deck.heroes.clone();
    heroes.sort_unstable();
    write_varint(&mut bytes, heroes.len() as u32);
    for h in heroes {
        write_varint(&mut bytes, h);
    }

    let main_cards: Vec<&DeckCardEntry> = deck
        .cards
        .iter()
        .filter(|c| c.sideboard_owner.is_none())
        .collect();
    let sb_cards: Vec<&DeckCardEntry> = deck
        .cards
        .iter()
        .filter(|c| c.sideboard_owner.is_some())
        .collect();

    let mut singles: Vec<u32> = main_cards
        .iter()
        .filter(|c| c.count == 1)
        .map(|c| c.dbf_id)
        .collect();
    let mut doubles: Vec<u32> = main_cards
        .iter()
        .filter(|c| c.count == 2)
        .map(|c| c.dbf_id)
        .collect();
    let mut multis: Vec<(u32, u32)> = main_cards
        .iter()
        .filter(|c| c.count > 2)
        .map(|c| (c.dbf_id, c.count))
        .collect();

    singles.sort_unstable();
    doubles.sort_unstable();
    multis.sort_by_key(|(id, _)| *id);

    write_varint(&mut bytes, singles.len() as u32);
    for id in singles {
        write_varint(&mut bytes, id);
    }

    write_varint(&mut bytes, doubles.len() as u32);
    for id in doubles {
        write_varint(&mut bytes, id);
    }

    write_varint(&mut bytes, multis.len() as u32);
    for (id, count) in multis {
        write_varint(&mut bytes, id);
        write_varint(&mut bytes, count);
    }

    if !sb_cards.is_empty() {
        write_varint(&mut bytes, 1);
        let mut sb_s: Vec<(u32, u32)> = sb_cards
            .iter()
            .filter(|c| c.count == 1)
            .map(|c| (c.dbf_id, c.sideboard_owner.unwrap()))
            .collect();
        let mut sb_d: Vec<(u32, u32)> = sb_cards
            .iter()
            .filter(|c| c.count == 2)
            .map(|c| (c.dbf_id, c.sideboard_owner.unwrap()))
            .collect();
        let mut sb_m: Vec<(u32, u32, u32)> = sb_cards
            .iter()
            .filter(|c| c.count > 2)
            .map(|c| (c.dbf_id, c.count, c.sideboard_owner.unwrap()))
            .collect();

        sb_s.sort_unstable();
        sb_d.sort_unstable();
        sb_m.sort_unstable();

        write_varint(&mut bytes, sb_s.len() as u32);
        for (id, owner) in sb_s {
            write_varint(&mut bytes, id);
            write_varint(&mut bytes, owner);
        }
        write_varint(&mut bytes, sb_d.len() as u32);
        for (id, owner) in sb_d {
            write_varint(&mut bytes, id);
            write_varint(&mut bytes, owner);
        }
        write_varint(&mut bytes, sb_m.len() as u32);
        for (id, count, owner) in sb_m {
            write_varint(&mut bytes, id);
            write_varint(&mut bytes, count);
            write_varint(&mut bytes, owner);
        }
    }

    STANDARD.encode(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_roundtrip_standard_deck_with_sideboard() {
        let deck = DecodedDeck {
            format: 2,
            heroes: vec![637], // Jaina (Mage)
            cards: vec![
                DeckCardEntry { dbf_id: 315, count: 2, sideboard_owner: None },
                DeckCardEntry { dbf_id: 555, count: 2, sideboard_owner: None },
                DeckCardEntry { dbf_id: 662, count: 1, sideboard_owner: None },
                DeckCardEntry { dbf_id: 90749, count: 1, sideboard_owner: None },
                DeckCardEntry { dbf_id: 113, count: 1, sideboard_owner: Some(90749) },
            ],
        };

        let encoded = encode_deck_string(&deck);
        assert!(encoded.starts_with("AAE"));

        let decoded = decode_deck_string(&encoded).expect("decode should succeed");
        assert_eq!(decoded.format, 2);
        assert_eq!(decoded.heroes, vec![637]);
        assert_eq!(decoded.cards.len(), 5);
        assert_eq!(
            decoded.cards.iter().filter(|c| c.sideboard_owner == Some(90749)).count(),
            1
        );
    }

    #[test]
    fn test_remember_copied_code_suppresses_self_triggered_clipboard() {
        let slot: Mutex<Option<(String, Instant)>> = Mutex::new(None);
        let deck = DecodedDeck {
            format: 2,
            heroes: vec![637],
            cards: vec![DeckCardEntry { dbf_id: 315, count: 2, sideboard_owner: None }],
        };
        let code = encode_deck_string(&deck);

        // Plain text without a valid deck code must not touch the suppression slot.
        assert_eq!(remember_copied_code(&slot, "随便一段文字 AAE-not-a-code"), None);
        assert!(slot.lock().unwrap().is_none());

        // Copied official deck text (with ### header) records the clean code.
        let text = format!("### 自制法\n# 职业：法师\n#\n{}\n", code);
        assert_eq!(remember_copied_code(&slot, &text), Some(code.clone()));
        let stored = slot.lock().unwrap().clone().unwrap();
        assert_eq!(stored.0, code);
        assert!(stored.1.elapsed() < std::time::Duration::from_secs(5));

        // Raw AAE code works too.
        let slot2: Mutex<Option<(String, Instant)>> = Mutex::new(None);
        assert_eq!(remember_copied_code(&slot2, &code), Some(code));
    }

    #[test]
    fn test_extract_from_hearthstone_clipboard_text() {
        let deck = DecodedDeck {
            format: 2,
            heroes: vec![637],
            cards: vec![
                DeckCardEntry { dbf_id: 315, count: 2, sideboard_owner: None },
                DeckCardEntry { dbf_id: 555, count: 2, sideboard_owner: None },
            ],
        };
        let code = encode_deck_string(&deck);
        let pasted = format!(
            "### 节奏奥秘法\n# 职业：法师\n# 模式：标准模式\n#\n{}\n# 想要使用这副套牌",
            code
        );

        assert_eq!(extract_deck_name_from_text(&pasted), Some("节奏奥秘法".to_string()));
        assert_eq!(extract_deck_code(&pasted), Some(code));
    }

    #[test]
    fn test_sideboard_multi_copy_uses_official_dbf_count_owner_order() {
        let deck = DecodedDeck {
            format: 2,
            heroes: vec![671],
            cards: vec![
                DeckCardEntry { dbf_id: 126621, count: 1, sideboard_owner: None },
                DeckCardEntry { dbf_id: 126618, count: 10, sideboard_owner: Some(126621) },
            ],
        };
        let encoded = encode_deck_string(&deck);
        let bytes = STANDARD.decode(&encoded).unwrap();
        let mut cursor = 0usize;
        assert_eq!(read_varint(&bytes, &mut cursor).unwrap(), 0); // reserved
        assert_eq!(read_varint(&bytes, &mut cursor).unwrap(), 1); // version
        assert_eq!(read_varint(&bytes, &mut cursor).unwrap(), 2); // format
        assert_eq!(read_varint(&bytes, &mut cursor).unwrap(), 1); // heroes count
        assert_eq!(read_varint(&bytes, &mut cursor).unwrap(), 671); // hero
        assert_eq!(read_varint(&bytes, &mut cursor).unwrap(), 1); // single
        assert_eq!(read_varint(&bytes, &mut cursor).unwrap(), 126621);
        assert_eq!(read_varint(&bytes, &mut cursor).unwrap(), 0); // double
        assert_eq!(read_varint(&bytes, &mut cursor).unwrap(), 0); // multi
        assert_eq!(read_varint(&bytes, &mut cursor).unwrap(), 1); // has_sideboard
        assert_eq!(read_varint(&bytes, &mut cursor).unwrap(), 0); // sb_single
        assert_eq!(read_varint(&bytes, &mut cursor).unwrap(), 0); // sb_double
        assert_eq!(read_varint(&bytes, &mut cursor).unwrap(), 1); // sb_multi
        // Official wire order: dbf_id -> count -> owner
        assert_eq!(read_varint(&bytes, &mut cursor).unwrap(), 126618);
        assert_eq!(read_varint(&bytes, &mut cursor).unwrap(), 10);
        assert_eq!(read_varint(&bytes, &mut cursor).unwrap(), 126621);
        assert_eq!(cursor, bytes.len());

        let decoded = decode_deck_string(&encoded).expect("decode should succeed");
        assert_eq!(decoded, deck);
    }

    #[test]
    fn test_real_beatrix_deck_code_roundtrip() {
        let code = "AAECAZ73BwTw/gbGrwflwQed3QcNnJ8EyaAEu48HupYHvrIHwbIHg8IH5sUH3NUHmd0Hm90HvN0H1+IHAAEBmt0Hnd0HAAA=";
        let decoded = decode_deck_string(code).expect("real Beatrix deck code should decode");
        assert_eq!(decoded.format, 2);
        assert_eq!(decoded.heroes, vec![129950]);
        let main_total: u32 = decoded
            .cards
            .iter()
            .filter(|c| c.sideboard_owner.is_none())
            .map(|c| c.count)
            .sum();
        assert_eq!(main_total, 30);
        let beatrix_sb: Vec<&DeckCardEntry> = decoded
            .cards
            .iter()
            .filter(|c| c.sideboard_owner == Some(126621))
            .collect();
        assert_eq!(beatrix_sb.len(), 1);
        assert_eq!(beatrix_sb[0].dbf_id, 126618);
        assert_eq!(beatrix_sb[0].count, 1);

        let reencoded = encode_deck_string(&decoded);
        assert_eq!(reencoded, code, "lossless roundtrip must match official code byte-for-byte");
    }
}
