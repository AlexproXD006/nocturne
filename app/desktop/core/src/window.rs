//! Where the window was and what it is made of, kept between runs in the same files as the Electron app.

use crate::write_atomic;
use serde::{Deserialize, Serialize};
use std::{fs, path::Path};

pub const MIN_SIZE: (f64, f64) = (880.0, 600.0);

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Bounds {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub x: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub y: Option<f64>,
    pub width: f64,
    pub height: f64,
    pub maximized: bool,
}

impl Default for Bounds {
    fn default() -> Self {
        Self { x: None, y: None, width: 1280.0, height: 820.0, maximized: false }
    }
}

/// A rectangle of the desktop where windows can be.
#[derive(Clone, Copy, Debug)]
pub struct Area {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Bounds {
    pub fn load(file: &Path) -> Self {
        let raw: serde_json::Value = fs::read(file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let (Some(width), Some(height)) = (raw["width"].as_f64(), raw["height"].as_f64()) else {
            return Self::default();
        };
        Self {
            x: raw["x"].as_f64(),
            y: raw["y"].as_f64(),
            width: width.clamp(MIN_SIZE.0, 10_000.0),
            height: height.clamp(MIN_SIZE.1, 10_000.0),
            maximized: raw["maximized"] == true,
        }
    }

    /// Not being able to is no reason to bother anyone.
    pub fn save(&self, file: &Path) {
        if let Ok(json) = serde_json::to_vec(self) {
            let _ = write_atomic(file, &json);
        }
    }

    /// The corner, unless it would be on a screen that is no longer there.
    pub fn visible_corner(&self, screens: &[Area]) -> Option<(f64, f64)> {
        let (x, y) = (self.x?, self.y?);
        let on = |a: &Area| x >= a.x - 50.0 && y >= a.y - 50.0 && x < a.x + a.width && y < a.y + a.height;
        screens.iter().any(on).then_some((x, y))
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Scheme {
    #[default]
    System,
    Light,
    Dark,
}

/// Whether the window lets the desktop through (Clear Glass), and as light or dark glass.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Backdrop {
    pub enabled: bool,
    pub scheme: Scheme,
}

impl Backdrop {
    pub fn from_json(raw: &serde_json::Value) -> Self {
        Self { enabled: raw["enabled"] == true, scheme: serde_json::from_value(raw["scheme"].clone()).unwrap_or_default() }
    }

    pub fn load(file: &Path) -> Self {
        let raw = fs::read(file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self::from_json(&raw)
    }

    pub fn save(&self, file: &Path) {
        if let Ok(json) = serde_json::to_vec(self) {
            let _ = write_atomic(file, &json);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn remembers_the_window_and_survives_a_broken_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("window-state.json");
        assert_eq!(Bounds::load(&file), Bounds::default());
        let b = Bounds { x: Some(-8.0), y: Some(20.0), width: 1400.0, height: 900.0, maximized: true };
        b.save(&file);
        assert_eq!(Bounds::load(&file), b);
        fs::write(&file, r#"{"width": 10, "height": 99999, "x": "no"}"#).unwrap();
        assert_eq!(Bounds::load(&file), Bounds { x: None, y: None, width: 880.0, height: 10_000.0, maximized: false });
        fs::write(&file, "{").unwrap();
        assert_eq!(Bounds::load(&file), Bounds::default());
    }

    #[test]
    fn does_not_open_on_a_screen_that_is_gone() {
        let b = Bounds { x: Some(2000.0), y: Some(100.0), ..Bounds::default() };
        let one = Area { x: 0.0, y: 0.0, width: 1920.0, height: 1040.0 };
        let two = Area { x: 1920.0, ..one };
        assert_eq!(b.visible_corner(&[one]), None);
        assert_eq!(b.visible_corner(&[one, two]), Some((2000.0, 100.0)));
        assert_eq!(Bounds::default().visible_corner(&[one]), None);
    }

    #[test]
    fn takes_the_backdrop_from_the_page_with_care() {
        assert_eq!(Backdrop::from_json(&json!({"enabled": true, "scheme": "dark"})), Backdrop { enabled: true, scheme: Scheme::Dark });
        assert_eq!(Backdrop::from_json(&json!({"enabled": "yes", "scheme": "pink"})), Backdrop::default());
        assert_eq!(Backdrop::from_json(&json!(null)), Backdrop::default());
    }
}
