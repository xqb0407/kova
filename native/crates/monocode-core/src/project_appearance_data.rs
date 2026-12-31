//! Kova 工作区外观静态数据（吉祥物 / 线条图标 / 头像风格）。
//! 由 Kova desktop 的 PROJECT_MASCOT_GLYPHS、DICEBEAR_ICON_NAMES、
//! AVATAR_STYLE_TABS 与 project-avatars.ts 生成，保持前后端可选图标一致。
//! 对应 SVG 资源位于 monocode-gpui/assets/kova。

pub const MASCOT_GLYPHS: [(&str, &str); 12] = [
    ("cat", "猫"),
    ("rabbit", "兔"),
    ("bird", "鸟"),
    ("fish", "鱼"),
    ("snail", "蜗牛"),
    ("squirrel", "松鼠"),
    ("bug", "虫"),
    ("turtle", "龟"),
    ("cherry", "樱桃"),
    ("donut", "甜甜圈"),
    ("pizza", "披萨"),
    ("bot", "机器人"),
];

pub const DICEBEAR_ICON_NAMES: &[&str] = &[
    "alarm",
    "archive",
    "award",
    "bag",
    "bandaid",
    "bank",
    "basket",
    "basket2",
    "basket3",
    "bell",
    "bicycle",
    "binoculars",
    "book",
    "bookshelf",
    "boombox",
    "box",
    "boxSeam",
    "boxes",
    "bricks",
    "briefcase",
    "brightnessHigh",
    "brush",
    "bucket",
    "bug",
    "building",
    "calculator",
    "camera",
    "cameraReels",
    "cart2",
    "cashCoin",
    "clock",
    "cloud",
    "cloudDrizzle",
    "cloudMoon",
    "cloudSnow",
    "clouds",
    "coin",
    "compass",
    "controller",
    "cup",
    "cupStraw",
    "dice5",
    "disc",
    "display",
    "doorClosed",
    "doorOpen",
    "dpad",
    "droplet",
    "easel",
    "egg",
    "eggFried",
    "emojiHeartEyes",
    "emojiLaughing",
    "emojiSmile",
    "emojiSmileUpsideDown",
    "emojiSunglasses",
    "emojiWink",
    "envelope",
    "eyeglasses",
    "flag",
    "flower1",
    "flower2",
    "flower3",
    "gem",
    "gift",
    "globe",
    "globe2",
    "handThumbsUp",
    "handbag",
    "hdd",
    "heart",
    "hourglass",
    "hourglassSplit",
    "house",
    "houseDoor",
    "inbox",
    "inboxes",
    "key",
    "keyboard",
    "ladder",
    "lamp",
    "laptop",
    "lightbulb",
    "lightning",
    "lightningCharge",
    "lock",
    "magic",
    "mailbox",
    "map",
    "megaphone",
    "minecart",
    "minecartLoaded",
    "moon",
    "moonStars",
    "mortarboard",
    "mouse",
    "mouse2",
    "newspaper",
    "paintBucket",
    "palette",
    "palette2",
    "paperclip",
    "pen",
    "pencil",
    "phone",
    "piggyBank",
    "pinAngle",
    "plug",
    "printer",
    "projector",
    "puzzle",
    "router",
    "scissors",
    "sdCard",
    "search",
    "send",
    "shop",
    "shopWindow",
    "signpost",
    "signpost2",
    "signpostSplit",
    "smartwatch",
    "snow",
    "snow2",
    "snow3",
    "speaker",
    "star",
    "stoplights",
    "stopwatch",
    "sun",
    "tablet",
    "thermometer",
    "ticketPerforated",
    "tornado",
    "trash",
    "trash2",
    "tree",
    "trophy",
    "truck",
    "truckFlatbed",
    "tsunami",
    "umbrella",
    "wallet",
    "wallet2",
    "watch",
    "webcam",
];

pub const AVATAR_STYLES: [(&str, &str); 5] = [
    ("gaze", "经典"),
    ("fun-emoji", "趣味"),
    ("bottts-neutral", "机器人"),
    ("croodles-neutral", "涂鸦"),
    ("pixel-art-neutral", "像素"),
];

pub const AVATAR_PRESET_IDS: &[&str] = &[
    "gaze-01",
    "gaze-02",
    "gaze-03",
    "gaze-04",
    "gaze-05",
    "gaze-06",
    "gaze-07",
    "gaze-08",
    "gaze-09",
    "gaze-10",
    "gaze-11",
    "gaze-12",
    "gaze-13",
    "gaze-14",
    "gaze-15",
    "gaze-16",
    "gaze-17",
    "gaze-18",
    "gaze-19",
    "gaze-20",
    "gaze-21",
    "gaze-22",
    "gaze-23",
    "gaze-24",
];

/// 预设浅色底盘（不含 #），编号与 Kova project-avatars.ts 一致。
pub const AVATAR_BACKGROUNDS: &[&str] = &[
    "f7efe7",
    "f9f2dd",
    "eef4e4",
    "e7f3f0",
    "eaf1f8",
    "f0edf8",
    "f9eaf1",
    "fbece5",
    "ecf4f2",
    "f8edf1",
    "eaf3ef",
    "f3edea",
    "fdeee8",
    "faf6df",
    "e6f6f2",
    "edf2f7",
    "f2effa",
    "fdf0e9",
    "f9edf2",
    "f1f4e6",
    "e8f4fd",
    "f7ece7",
    "faf5e2",
    "eef0f3",
];

pub const DICEBEAR_STYLE_IDS: &[&str] = &[
    "adventurer-neutral",
    "adventurer",
    "avataaars-neutral",
    "avataaars",
    "big-ears-neutral",
    "big-ears",
    "big-smile",
    "blobs",
    "bottts-neutral",
    "bottts",
    "cameo",
    "clay",
    "constellation",
    "critters",
    "croodles-neutral",
    "croodles",
    "cutouts",
    "disco",
    "dylan",
    "fun-emoji",
    "gaze",
    "glass",
    "glyphs",
    "icons",
    "identicon",
    "initial-face",
    "initials",
    "landscape",
    "line-face",
    "loops",
    "lorelei-neutral",
    "lorelei",
    "marbles",
    "micah",
    "miniavs",
    "moods",
    "notionists-neutral",
    "notionists",
    "open-peeps",
    "patchwork",
    "personas",
    "pixel-art-neutral",
    "pixel-art",
    "pixelbot",
    "planets",
    "rings",
    "shadows",
    "shape-grid",
    "shapes",
    "slice",
    "sprouts",
    "squircles",
    "stack",
    "stripes",
    "thumbs",
    "toon-head",
    "triangles",
    "voxel-art",
    "voxel-bot",
    "waves",
    "weave",
];

pub const AVATAR_ROLLS: usize = 4;
pub const AVATAR_CELLS: usize = 32;

pub fn is_mascot_glyph(value: &str) -> bool {
    MASCOT_GLYPHS.iter().any(|(id, _)| *id == value)
}

pub fn is_dicebear_icon_name(value: &str) -> bool {
    DICEBEAR_ICON_NAMES.contains(&value)
}

/// 校验 Kova glyph 值：12 个吉祥物 id 或 dicebear:icons:<已知图标名>。
pub fn is_glyph_value(value: &str) -> bool {
    is_mascot_glyph(value)
        || value
            .strip_prefix("dicebear:icons:")
            .is_some_and(is_dicebear_icon_name)
}

fn hex6(value: &str) -> bool {
    value.len() == 6 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn seed_valid(value: &str) -> bool {
    (4..=16).contains(&value.len())
        && value.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

/// 校验 Kova avatar 值：旧 Gaze 预设或 dicebear:<style>:<bg>:<seed>。
pub fn is_avatar_value(value: &str) -> bool {
    if AVATAR_PRESET_IDS.contains(&value) {
        return true;
    }
    if let Some(rest) = value.strip_prefix("gaze-r-") {
        let mut parts = rest.split('-');
        return matches!(
            (parts.next(), parts.next(), parts.next(), parts.next()),
            (Some(body), Some(bg), Some(seed), None)
                if hex6(body) && hex6(bg) && seed_valid(seed)
        );
    }
    let Some(rest) = value.strip_prefix("dicebear:") else {
        return false;
    };
    let parts: Vec<&str> = rest.split(':').collect();
    parts.len() == 3
        && DICEBEAR_STYLE_IDS.contains(&parts[0])
        && hex6(parts[1])
        && seed_valid(parts[2])
}
