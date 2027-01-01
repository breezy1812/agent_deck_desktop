//! Tray icons: a coloured disc with the number of waiting sessions. Same colours as the
//! PowerShell version.

pub const SIZE: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Badge {
    Connecting,
    Error,
    Paused(usize),
    Waiting(usize),
    Quiet,
}

/// Five columns by seven rows, one string per row.
#[rustfmt::skip]
fn glyph(c: char) -> [&'static str; 7] {
    match c {
        '0' => [" ### ", "#   #", "#   #", "#   #", "#   #", "#   #", " ### "],
        '1' => ["  #  ", " ##  ", "  #  ", "  #  ", "  #  ", "  #  ", " ### "],
        '2' => [" ### ", "#   #", "    #", "   # ", "  #  ", " #   ", "#####"],
        '3' => [" ### ", "#   #", "    #", "  ## ", "    #", "#   #", " ### "],
        '4' => ["   # ", "  ## ", " # # ", "#  # ", "#####", "   # ", "   # "],
        '5' => ["#####", "#    ", "#### ", "    #", "    #", "#   #", " ### "],
        '6' => [" ### ", "#    ", "#    ", "#### ", "#   #", "#   #", " ### "],
        '7' => ["#####", "    #", "   # ", "  #  ", "  #  ", "  #  ", "  #  "],
        '8' => [" ### ", "#   #", "#   #", " ### ", "#   #", "#   #", " ### "],
        '9' => [" ### ", "#   #", "#   #", " ####", "    #", "    #", " ### "],
        '+' => ["     ", "  #  ", "  #  ", "#####", "  #  ", "  #  ", "     "],
        'A' => [" ### ", "#   #", "#   #", "#####", "#   #", "#   #", "#   #"],
        '!' => ["  #  ", "  #  ", "  #  ", "  #  ", "     ", "  #  ", "     "],
        // Pause sign, and three dots.
        '|' => ["## ##", "## ##", "## ##", "## ##", "## ##", "## ##", "## ##"],
        _ => ["     ", "     ", "     ", "# # #", "     ", "     ", "     "],
    }
}

fn number(count: usize) -> String {
    if count > 9 {
        "9+".into()
    } else {
        count.to_string()
    }
}

/// RGBA pixels, row by row.
pub fn draw(badge: Badge) -> Vec<u8> {
    let (text, [r, g, b]) = match badge {
        Badge::Connecting => ("…".into(), [120, 144, 156]),
        Badge::Error => ("!".into(), [211, 47, 47]),
        Badge::Paused(0) => ("|".into(), [158, 158, 158]),
        Badge::Paused(count) => (number(count), [158, 158, 158]),
        Badge::Waiting(count) => (number(count), [245, 124, 0]),
        Badge::Quiet => ("A".into(), [84, 110, 122]),
    };
    let mut pixels = vec![0; SIZE * SIZE * 4];
    let center = (SIZE as f32 - 1.) / 2.;
    for y in 0..SIZE {
        for x in 0..SIZE {
            let distance = (x as f32 - center).hypot(y as f32 - center);
            let alpha = ((center + 0.5 - distance).clamp(0., 1.) * 255.) as u8;
            pixels[(y * SIZE + x) * 4..][..4].copy_from_slice(&[r, g, b, alpha]);
        }
    }
    let glyphs: Vec<_> = text.chars().map(glyph).collect();
    let scale = if glyphs.len() == 1 { 3 } else { 2 };
    let width = (glyphs.len() * 6 - 1) * scale;
    let (left, top) = ((SIZE - width) / 2, (SIZE - 7 * scale) / 2);
    for (index, rows) in glyphs.iter().enumerate() {
        for (row, line) in rows.iter().enumerate() {
            for (column, _) in line.bytes().enumerate().filter(|(_, c)| *c == b'#') {
                for dot in 0..scale * scale {
                    let x = left + (index * 6 + column) * scale + dot % scale;
                    let y = top + row * scale + dot / scale;
                    pixels[(y * SIZE + x) * 4..][..4].fill(255);
                }
            }
        }
    }
    pixels
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_state_looks_different_and_fits() {
        let mut badges = vec![Badge::Connecting, Badge::Error, Badge::Quiet];
        badges.extend([0, 1, 10].map(Badge::Paused));
        badges.extend((1..=10).map(Badge::Waiting));
        let icons: Vec<_> = badges.iter().map(|badge| draw(*badge)).collect();
        for (i, icon) in icons.iter().enumerate() {
            assert_eq!(icon.len(), SIZE * SIZE * 4);
            assert_eq!(icon[3], 0, "the corner is transparent");
            assert!(icon.chunks(4).any(|p| p == [255; 4]), "{:?}", badges[i]);
            assert!(!icons[..i].contains(icon), "{:?}", badges[i]);
        }
        assert_eq!(draw(Badge::Waiting(10)), draw(Badge::Waiting(99)));
    }
}
