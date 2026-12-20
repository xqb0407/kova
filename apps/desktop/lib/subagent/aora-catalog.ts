/**
 * Aora 角色目录（纯数据，无运行时依赖）。
 *
 * 由 `@aora-bot/react` 的主题清单 + 核心 cast 生成：每套主题只收它自己的角色
 * （ThemeMember kind 不为 "borrowed"），共 7 套 / 122 个角色；
 * 另有核心 roster 71 个角色，放在「核心」相册。
 * 升级 @aora-bot/react 后重跑：
 *
 *   cd apps/desktop && bun scripts/generate-aora-avatar-catalog.mjs
 *
 * 生成物与引擎版本绑定：shape/color 是主题包里的稳定标识，不要手改。
 */

export interface AoraThemeCard {
  /** 角色 id（主题内或核心 roster 内唯一） */
  id: string;
  zh: string;
  en: string;
  /** 引擎 shape id（渲染时显式传入，避免主题未安装时走 cast 查询） */
  shape: string;
  /** 引擎调色板 color id */
  color: string;
  /** 非默认脸型（缺省 = cute） */
  face?: string;
  /** 线脸鼻子（缺省不画） */
  nose?: string;
}

export interface AoraThemeAlbum {
  /** 相册 id；主题相册同时是 @aora-bot/react/themes/<id> 的子路径 */
  id: string;
  zh: string;
  en: string;
  /** 相册的画风系列（通常是 vector） */
  style: string;
  /** 相册的 variant（主题签名画风，核心 roster 为 solid） */
  variant: string;
  cards: readonly AoraThemeCard[];
}

export const AORA_THEMES = [
  {
    "id": "halloween",
    "zh": "万圣节",
    "en": "Halloween",
    "style": "vector",
    "variant": "doodle",
    "cards": [
      {
        "id": "floaty",
        "zh": "飘飘",
        "en": "Floaty",
        "shape": "spook",
        "color": "cream"
      },
      {
        "id": "gourdy",
        "zh": "南南",
        "en": "Gourdy",
        "shape": "pumpkin",
        "color": "orange"
      },
      {
        "id": "coal",
        "zh": "煤球",
        "en": "Coal",
        "shape": "nightcat",
        "color": "night"
      },
      {
        "id": "flitter",
        "zh": "蝠蝠",
        "en": "Flitter",
        "shape": "batling",
        "color": "violet"
      },
      {
        "id": "bubbles",
        "zh": "咕咕",
        "en": "Bubbles",
        "shape": "cauldron",
        "color": "night"
      },
      {
        "id": "hatty",
        "zh": "帽帽",
        "en": "Hatty",
        "shape": "witch",
        "color": "green"
      },
      {
        "id": "twisty",
        "zh": "橘橘",
        "en": "Twisty",
        "shape": "toffee",
        "color": "orange"
      },
      {
        "id": "creaky",
        "zh": "屋屋",
        "en": "Creaky",
        "shape": "manor",
        "color": "night"
      },
      {
        "id": "wisp",
        "zh": "溜溜",
        "en": "Wisp",
        "shape": "wisp",
        "color": "lilac"
      },
      {
        "id": "knotty",
        "zh": "枝枝",
        "en": "Knotty",
        "shape": "deadtree",
        "color": "brown"
      },
      {
        "id": "patch",
        "zh": "稻稻",
        "en": "Patch",
        "shape": "scarecrow",
        "color": "cream"
      },
      {
        "id": "resty",
        "zh": "安安",
        "en": "Resty",
        "shape": "tombstone",
        "color": "lilac"
      },
      {
        "id": "corny",
        "zh": "甜甜",
        "en": "Corny",
        "shape": "candycorn",
        "color": "orange"
      },
      {
        "id": "wraps",
        "zh": "绷绷",
        "en": "Wraps",
        "shape": "mummy",
        "color": "cream"
      },
      {
        "id": "rattle",
        "zh": "骨骨",
        "en": "Rattle",
        "shape": "skull",
        "color": "cream"
      },
      {
        "id": "dangle",
        "zh": "丝丝",
        "en": "Dangle",
        "shape": "spider",
        "color": "night"
      },
      {
        "id": "hoot",
        "zh": "呼呼",
        "en": "Hoot",
        "shape": "owl",
        "color": "brown"
      },
      {
        "id": "pail",
        "zh": "桶桶",
        "en": "Pail",
        "shape": "pail",
        "color": "orange"
      },
      {
        "id": "wick",
        "zh": "蜡蜡",
        "en": "Wick",
        "shape": "candle",
        "color": "pink"
      },
      {
        "id": "cape",
        "zh": "斗斗",
        "en": "Cape",
        "shape": "vampire",
        "color": "cyan"
      },
      {
        "id": "witchmochi",
        "zh": "巫师帽糯糯",
        "en": "Witch Hat Mochi",
        "shape": "witchmochi",
        "color": "cream"
      },
      {
        "id": "lanternmiso",
        "zh": "南瓜灯喵喵",
        "en": "Lantern Miso",
        "shape": "lanterncat",
        "color": "night"
      },
      {
        "id": "nightcapluna",
        "zh": "睡帽露娜",
        "en": "Nightcap Luna",
        "shape": "nightcapmoon",
        "color": "yellow"
      }
    ]
  },
  {
    "id": "christmas",
    "zh": "圣诞节",
    "en": "Christmas",
    "style": "vector",
    "variant": "felt",
    "cards": [
      {
        "id": "xm-tree",
        "zh": "杉杉",
        "en": "Spruce",
        "shape": "xm-tree",
        "color": "pine"
      },
      {
        "id": "xm-snowman",
        "zh": "堆堆",
        "en": "Chilly",
        "shape": "xm-snowman",
        "color": "snow"
      },
      {
        "id": "xm-ginger",
        "zh": "姜姜",
        "en": "Crumb",
        "shape": "xm-ginger",
        "color": "brown"
      },
      {
        "id": "xm-deer",
        "zh": "驯驯",
        "en": "Fawn",
        "shape": "xm-deer",
        "color": "cocoa"
      },
      {
        "id": "xm-stocking",
        "zh": "袜袜",
        "en": "Cozy",
        "shape": "xm-stocking",
        "color": "crimson"
      },
      {
        "id": "xm-cane",
        "zh": "拐拐",
        "en": "Hooky",
        "shape": "xm-cane",
        "color": "snow"
      },
      {
        "id": "xm-globe",
        "zh": "莹莹",
        "en": "Swirly",
        "shape": "xm-globe",
        "color": "sky"
      },
      {
        "id": "xm-santa",
        "zh": "胡胡",
        "en": "Jolly",
        "shape": "xm-santa",
        "color": "peach"
      },
      {
        "id": "xm-cocoa",
        "zh": "可可",
        "en": "Mocha",
        "shape": "xm-cocoa",
        "color": "pine"
      },
      {
        "id": "xm-bauble",
        "zh": "挂挂",
        "en": "Bobble",
        "shape": "xm-bauble",
        "color": "yellow"
      },
      {
        "id": "xm-mochi-hat",
        "zh": "圣诞帽糯糯",
        "en": "Santa Hat Mochi",
        "shape": "xm-mochi-hat",
        "color": "snow"
      },
      {
        "id": "xm-chirp-hat",
        "zh": "大号圣诞帽啾啾",
        "en": "Big Hat Chirp",
        "shape": "xm-chirp-hat",
        "color": "yellow"
      },
      {
        "id": "xm-waddle-scarf",
        "zh": "针织围巾摇摇",
        "en": "Knit Scarf Waddle",
        "shape": "xm-waddle-scarf",
        "color": "night"
      },
      {
        "id": "xm-miso-antlers",
        "zh": "鹿角发箍喵喵",
        "en": "Antler Miso",
        "shape": "xm-miso-antlers",
        "color": "brown"
      },
      {
        "id": "xm-kiki-muffs",
        "zh": "耳罩琪琪",
        "en": "Earmuff Kiki",
        "shape": "xm-kiki-muffs",
        "color": "peach"
      },
      {
        "id": "xm-pokey-mittens",
        "zh": "连指手套刺刺",
        "en": "Mitten Pokey",
        "shape": "xm-pokey-mittens",
        "color": "pine"
      },
      {
        "id": "xm-pud-holly",
        "zh": "冬青枝布布",
        "en": "Holly Pud",
        "shape": "xm-pud-holly",
        "color": "cocoa"
      },
      {
        "id": "xm-chime-holly",
        "zh": "冬青枝叮叮",
        "en": "Holly Chime",
        "shape": "xm-chime-holly",
        "color": "yellow"
      }
    ]
  },
  {
    "id": "spring-festival",
    "zh": "春节",
    "en": "Spring Festival",
    "style": "vector",
    "variant": "papercut",
    "cards": [
      {
        "id": "sf-tangyuan",
        "zh": "宵宵",
        "en": "Dollop",
        "shape": "sf-tangyuan",
        "color": "cream"
      },
      {
        "id": "sf-hongbao",
        "zh": "红红",
        "en": "Packet",
        "shape": "sf-hongbao",
        "color": "red"
      },
      {
        "id": "sf-firecracker",
        "zh": "噼噼",
        "en": "Crackle",
        "shape": "sf-firecracker",
        "color": "red"
      },
      {
        "id": "sf-fu",
        "zh": "福福",
        "en": "Bliss",
        "shape": "sf-fu",
        "color": "red"
      },
      {
        "id": "sf-nian",
        "zh": "年年",
        "en": "Rumble",
        "shape": "sf-nian",
        "color": "night"
      },
      {
        "id": "sf-knot",
        "zh": "结结",
        "en": "Tassel",
        "shape": "sf-knot",
        "color": "red"
      },
      {
        "id": "sf-orange",
        "zh": "吉吉",
        "en": "Zest",
        "shape": "sf-orange",
        "color": "orange"
      },
      {
        "id": "sf-goat",
        "zh": "羊羊",
        "en": "Baa",
        "shape": "sf-goat",
        "color": "cream"
      },
      {
        "id": "sf-koi",
        "zh": "锦锦",
        "en": "Swish",
        "shape": "sf-koi",
        "color": "cream"
      },
      {
        "id": "sf-ingot",
        "zh": "元元",
        "en": "Nugget",
        "shape": "sf-ingot",
        "color": "yellow"
      },
      {
        "id": "sf-kiki-tiger",
        "zh": "虎头帽琪琪",
        "en": "Tiger Hat Kiki",
        "shape": "sf-kiki-tiger",
        "color": "brown"
      },
      {
        "id": "sf-waddle-scarf",
        "zh": "红围巾摇摇",
        "en": "Red Scarf Waddle",
        "shape": "sf-waddle-scarf",
        "color": "night"
      },
      {
        "id": "sf-hop-lantern",
        "zh": "小灯笼跳跳",
        "en": "Lantern Hop",
        "shape": "sf-hop-lantern",
        "color": "blush"
      },
      {
        "id": "sf-maru-collar",
        "zh": "唐装立领丸丸",
        "en": "Mandarin Collar Maru",
        "shape": "sf-maru-collar",
        "color": "blush"
      },
      {
        "id": "sf-mochi-fu",
        "zh": "福字胸章糯糯",
        "en": "Fortune Badge Mochi",
        "shape": "sf-mochi-fu",
        "color": "cream"
      },
      {
        "id": "sf-lulu-crackers",
        "zh": "鞭炮耳坠露露",
        "en": "Firecracker Earrings Lulu",
        "shape": "sf-lulu-crackers",
        "color": "green"
      },
      {
        "id": "sf-nook-couplets",
        "zh": "春联窝窝",
        "en": "Couplets Nook",
        "shape": "sf-nook-couplets",
        "color": "orange"
      },
      {
        "id": "sf-chirp-lion",
        "zh": "舞狮帽啾啾",
        "en": "Lion Hat Chirp",
        "shape": "sf-chirp-lion",
        "color": "yellow"
      }
    ]
  },
  {
    "id": "mid-autumn",
    "zh": "中秋节",
    "en": "Mid-Autumn",
    "style": "vector",
    "variant": "lantern",
    "cards": [
      {
        "id": "ma-mooncake",
        "zh": "饼饼",
        "en": "Cakey",
        "shape": "ma-mooncake",
        "color": "crust"
      },
      {
        "id": "ma-rabbit",
        "zh": "玉玉",
        "en": "Jadey",
        "shape": "ma-rabbit",
        "color": "ivory"
      },
      {
        "id": "ma-lantern",
        "zh": "拉拉",
        "en": "Tuggy",
        "shape": "ma-lantern",
        "color": "red"
      },
      {
        "id": "ma-osmanthus",
        "zh": "桂桂",
        "en": "Sprig",
        "shape": "ma-osmanthus",
        "color": "yellow"
      },
      {
        "id": "ma-moon",
        "zh": "皎皎",
        "en": "Beamy",
        "shape": "ma-moon",
        "color": "cream"
      },
      {
        "id": "ma-pomelo",
        "zh": "柚柚",
        "en": "Zesty",
        "shape": "ma-pomelo",
        "color": "blush"
      },
      {
        "id": "ma-skylantern",
        "zh": "祈祈",
        "en": "Wishy",
        "shape": "ma-skylantern",
        "color": "orange"
      },
      {
        "id": "ma-crab",
        "zh": "蟹蟹",
        "en": "Pinchy",
        "shape": "ma-crab",
        "color": "indigo"
      },
      {
        "id": "ma-mochi-ears",
        "zh": "兔耳朵糯糯",
        "en": "Bunny Ears Mochi",
        "shape": "ma-mochi-ears",
        "color": "jade"
      },
      {
        "id": "ma-hop-cake",
        "zh": "月饼跳跳",
        "en": "Mooncake Hop",
        "shape": "ma-hop-cake",
        "color": "ivory"
      },
      {
        "id": "ma-chirp-cake",
        "zh": "月饼啾啾",
        "en": "Mooncake Chirp",
        "shape": "ma-chirp-cake",
        "color": "yellow"
      },
      {
        "id": "ma-lulu-pin",
        "zh": "桂花簪露露",
        "en": "Osmanthus Pin Lulu",
        "shape": "ma-lulu-pin",
        "color": "blush"
      },
      {
        "id": "ma-kiki-pin",
        "zh": "桂花簪琪琪",
        "en": "Osmanthus Pin Kiki",
        "shape": "ma-kiki-pin",
        "color": "cream"
      },
      {
        "id": "ma-miso-lamp",
        "zh": "小灯笼喵喵",
        "en": "Lantern Miso",
        "shape": "ma-miso-lamp",
        "color": "orange"
      },
      {
        "id": "ma-waddle-lamp",
        "zh": "小灯笼摇摇",
        "en": "Lantern Waddle",
        "shape": "ma-waddle-lamp",
        "color": "indigo"
      },
      {
        "id": "ma-bao-hat",
        "zh": "柚子皮帽包包",
        "en": "Peel Hat Bao",
        "shape": "ma-bao-hat",
        "color": "ivory"
      },
      {
        "id": "ma-pip-hat",
        "zh": "柚子皮帽团团",
        "en": "Peel Hat Pip",
        "shape": "ma-pip-hat",
        "color": "yellow"
      }
    ]
  },
  {
    "id": "easter",
    "zh": "复活节",
    "en": "Easter",
    "style": "vector",
    "variant": "pastel",
    "cards": [
      {
        "id": "ea-dapple",
        "zh": "绘绘",
        "en": "Dapple",
        "shape": "ea-dapple",
        "color": "sky"
      },
      {
        "id": "ea-wicker",
        "zh": "筐筐",
        "en": "Wicker",
        "shape": "ea-wicker",
        "color": "butter"
      },
      {
        "id": "ea-cocoa",
        "zh": "啃啃",
        "en": "Cocoa",
        "shape": "ea-cocoa",
        "color": "cocoa"
      },
      {
        "id": "ea-crunchy",
        "zh": "卜卜",
        "en": "Crunchy",
        "shape": "ea-crunchy",
        "color": "carrot"
      },
      {
        "id": "ea-posy",
        "zh": "菊菊",
        "en": "Posy",
        "shape": "ea-posy",
        "color": "ivory"
      },
      {
        "id": "ea-breezy",
        "zh": "蝶蝶",
        "en": "Breezy",
        "shape": "ea-breezy",
        "color": "lilac"
      },
      {
        "id": "ea-peeky",
        "zh": "叽叽",
        "en": "Peeky",
        "shape": "ea-peeky",
        "color": "butter"
      },
      {
        "id": "ea-hop-crown",
        "zh": "花环跳跳",
        "en": "Flower Crown Hop",
        "shape": "ea-hop-crown",
        "color": "ivory"
      },
      {
        "id": "ea-chirp-shell",
        "zh": "蛋壳帽啾啾",
        "en": "Shell Cap Chirp",
        "shape": "ea-chirp-shell",
        "color": "butter"
      },
      {
        "id": "ea-mochi-ears",
        "zh": "兔耳发箍糯糯",
        "en": "Bunny Ears Mochi",
        "shape": "ea-mochi-ears",
        "color": "sky"
      },
      {
        "id": "ea-momo-ears",
        "zh": "兔耳发箍桃桃",
        "en": "Bunny Ears Momo",
        "shape": "ea-momo-ears",
        "color": "blush"
      },
      {
        "id": "ea-waddle-shell",
        "zh": "蛋壳帽摇摇",
        "en": "Shell Cap Waddle",
        "shape": "ea-waddle-shell",
        "color": "sky"
      },
      {
        "id": "ea-kiki-crown",
        "zh": "花环琪琪",
        "en": "Flower Crown Kiki",
        "shape": "ea-kiki-crown",
        "color": "butter"
      },
      {
        "id": "ea-lulu-bow",
        "zh": "粉彩蝴蝶结露露",
        "en": "Pastel Bow Lulu",
        "shape": "ea-lulu-bow",
        "color": "lilac"
      },
      {
        "id": "ea-hammy-basket",
        "zh": "提篮囤囤",
        "en": "Basket Hammy",
        "shape": "ea-hammy-basket",
        "color": "carrot"
      }
    ]
  },
  {
    "id": "summer",
    "zh": "夏日",
    "en": "Summer",
    "style": "vector",
    "variant": "soda",
    "cards": [
      {
        "id": "sm-popsicle",
        "zh": "棒棒",
        "en": "Popsy",
        "shape": "sm-popsicle",
        "color": "pink"
      },
      {
        "id": "sm-coconut",
        "zh": "椰椰",
        "en": "Nutty",
        "shape": "sm-coconut",
        "color": "grass"
      },
      {
        "id": "sm-ring",
        "zh": "泳泳",
        "en": "Bobber",
        "shape": "sm-ring",
        "color": "ivory"
      },
      {
        "id": "sm-castle",
        "zh": "筑筑",
        "en": "Turret",
        "shape": "sm-castle",
        "color": "sand"
      },
      {
        "id": "sm-fan",
        "zh": "扇扇",
        "en": "Whirly",
        "shape": "sm-fan",
        "color": "sky"
      },
      {
        "id": "sm-ice",
        "zh": "凉凉",
        "en": "Cubey",
        "shape": "sm-ice",
        "color": "sky"
      },
      {
        "id": "sm-pineapple",
        "zh": "菠菠",
        "en": "Pina",
        "shape": "sm-pineapple",
        "color": "lemon"
      },
      {
        "id": "sm-shell",
        "zh": "珠珠",
        "en": "Pearly",
        "shape": "sm-shell",
        "color": "orange"
      },
      {
        "id": "sm-cicada",
        "zh": "知知",
        "en": "Chirr",
        "shape": "sm-cicada",
        "color": "lagoon"
      },
      {
        "id": "sm-miso-shades",
        "zh": "墨镜喵喵",
        "en": "Shades Miso",
        "shape": "sm-miso-shades",
        "color": "lemon"
      },
      {
        "id": "sm-waddle-goggles",
        "zh": "泳镜摇摇",
        "en": "Goggles Waddle",
        "shape": "sm-waddle-goggles",
        "color": "aqua"
      },
      {
        "id": "sm-chirp-hat",
        "zh": "草帽啾啾",
        "en": "Straw Hat Chirp",
        "shape": "sm-chirp-hat",
        "color": "lemon"
      },
      {
        "id": "sm-hop-hat",
        "zh": "草帽跳跳",
        "en": "Straw Hat Hop",
        "shape": "sm-hop-hat",
        "color": "pink"
      },
      {
        "id": "sm-bruno-melon",
        "zh": "西瓜熊熊",
        "en": "Watermelon Bruno",
        "shape": "sm-bruno-melon",
        "color": "sand"
      },
      {
        "id": "sm-koko-lei",
        "zh": "花环抱抱",
        "en": "Lei Koko",
        "shape": "sm-koko-lei",
        "color": "sky"
      },
      {
        "id": "sm-leo-sunscreen",
        "zh": "防晒霜狮狮",
        "en": "Sunscreen Leo",
        "shape": "sm-leo-sunscreen",
        "color": "orange"
      },
      {
        "id": "sm-scoop-shades",
        "zh": "墨镜冰冰",
        "en": "Shades Scoop",
        "shape": "sm-scoop-shades",
        "color": "pink"
      }
    ]
  },
  {
    "id": "valentine",
    "zh": "情人节",
    "en": "Valentine's Day",
    "style": "vector",
    "variant": "candy",
    "cards": [
      {
        "id": "vl-bonbon",
        "zh": "巧巧",
        "en": "Bonbon",
        "shape": "vl-bonbon",
        "color": "blush"
      },
      {
        "id": "vl-rose",
        "zh": "瑰瑰",
        "en": "Rosy",
        "shape": "vl-rose",
        "color": "red"
      },
      {
        "id": "vl-cherub",
        "zh": "丘丘",
        "en": "Dimple",
        "shape": "vl-cherub",
        "color": "ivory"
      },
      {
        "id": "vl-ring",
        "zh": "戒戒",
        "en": "Vow",
        "shape": "vl-ring",
        "color": "lilac"
      },
      {
        "id": "vl-dove",
        "zh": "鸽鸽",
        "en": "Coo",
        "shape": "vl-dove",
        "color": "ivory"
      },
      {
        "id": "vl-dipped",
        "zh": "蘸蘸",
        "en": "Drizzle",
        "shape": "vl-dipped",
        "color": "red"
      },
      {
        "id": "vl-mochi-stickers",
        "zh": "脸颊爱心贴糯糯",
        "en": "Heart Stickers Mochi",
        "shape": "vl-mochi-stickers",
        "color": "lilac"
      },
      {
        "id": "vl-miso-bowtie",
        "zh": "领结喵喵",
        "en": "Bow Tie Miso",
        "shape": "vl-miso-bowtie",
        "color": "yellow"
      },
      {
        "id": "vl-waddle-bowtie",
        "zh": "领结摇摇",
        "en": "Bow Tie Waddle",
        "shape": "vl-waddle-bowtie",
        "color": "plum"
      },
      {
        "id": "vl-bruno-rose",
        "zh": "玫瑰熊熊",
        "en": "Rose Bruno",
        "shape": "vl-bruno-rose",
        "color": "cocoa"
      },
      {
        "id": "vl-hop-glasses",
        "zh": "爱心眼镜跳跳",
        "en": "Heart Glasses Hop",
        "shape": "vl-hop-glasses",
        "color": "blush"
      },
      {
        "id": "vl-oink-stickers",
        "zh": "脸颊爱心贴哼哼",
        "en": "Heart Stickers Oink",
        "shape": "vl-oink-stickers",
        "color": "blush"
      },
      {
        "id": "vl-kiki-letter",
        "zh": "情书琪琪",
        "en": "Love Letter Kiki",
        "shape": "vl-kiki-letter",
        "color": "blush"
      },
      {
        "id": "vl-chirp-headband",
        "zh": "爱心发箍啾啾",
        "en": "Heart Headband Chirp",
        "shape": "vl-chirp-headband",
        "color": "yellow"
      }
    ]
  }
] as const satisfies readonly AoraThemeAlbum[];

/** 核心 roster（不含主题皮肤），手动挑选用 */
export const AORA_CORE_ALBUM = {
  "id": "core",
  "zh": "核心",
  "en": "Core",
  "style": "vector",
  "variant": "solid",
  "cards": [
    {
      "id": "dot",
      "zh": "球球",
      "en": "Dot",
      "shape": "circle",
      "color": "cream",
      "face": "capsule"
    },
    {
      "id": "mochi",
      "zh": "糯糯",
      "en": "Mochi",
      "shape": "mochi",
      "color": "blue"
    },
    {
      "id": "pip",
      "zh": "团团",
      "en": "Pip",
      "shape": "blob",
      "color": "cyan"
    },
    {
      "id": "byte",
      "zh": "比特",
      "en": "Byte",
      "shape": "pebble",
      "color": "violet"
    },
    {
      "id": "momo",
      "zh": "桃桃",
      "en": "Momo",
      "shape": "egg",
      "color": "red"
    },
    {
      "id": "bao",
      "zh": "包包",
      "en": "Bao",
      "shape": "bun",
      "color": "yellow"
    },
    {
      "id": "teal",
      "zh": "青青",
      "en": "Teal",
      "shape": "tofu",
      "color": "cyan"
    },
    {
      "id": "tato",
      "zh": "薯薯",
      "en": "Tato",
      "shape": "pill",
      "color": "red"
    },
    {
      "id": "hexa",
      "zh": "六六",
      "en": "Hexa",
      "shape": "hex",
      "color": "cyan"
    },
    {
      "id": "tri",
      "zh": "尖尖",
      "en": "Tri",
      "shape": "onigiri",
      "color": "magenta"
    },
    {
      "id": "gemma",
      "zh": "晶晶",
      "en": "Gemma",
      "shape": "gem",
      "color": "cyan"
    },
    {
      "id": "nimbo",
      "zh": "云宝",
      "en": "Nimbo",
      "shape": "cloud",
      "color": "blue"
    },
    {
      "id": "dew",
      "zh": "滴滴",
      "en": "Dew",
      "shape": "drop",
      "color": "blue"
    },
    {
      "id": "leafy",
      "zh": "叶叶",
      "en": "Leafy",
      "shape": "leaf",
      "color": "green"
    },
    {
      "id": "bloom",
      "zh": "仙仙",
      "en": "Bloom",
      "shape": "flower",
      "color": "magenta"
    },
    {
      "id": "lucky",
      "zh": "幸幸",
      "en": "Lucky",
      "shape": "clover",
      "color": "green"
    },
    {
      "id": "sprout",
      "zh": "芽芽",
      "en": "Sprout",
      "shape": "sprout",
      "color": "green"
    },
    {
      "id": "shroom",
      "zh": "菇菇",
      "en": "Shroom",
      "shape": "mushroom",
      "color": "red"
    },
    {
      "id": "oak",
      "zh": "橡橡",
      "en": "Oak",
      "shape": "acorn",
      "color": "brown"
    },
    {
      "id": "pokey",
      "zh": "刺刺",
      "en": "Pokey",
      "shape": "cactus",
      "color": "green"
    },
    {
      "id": "aubie",
      "zh": "茄茄",
      "en": "Aubie",
      "shape": "eggplant",
      "color": "violet"
    },
    {
      "id": "nashi",
      "zh": "梨梨",
      "en": "Nashi",
      "shape": "pear",
      "color": "yellow"
    },
    {
      "id": "pomme",
      "zh": "苹苹",
      "en": "Pomme",
      "shape": "apple",
      "color": "green"
    },
    {
      "id": "berry",
      "zh": "莓莓",
      "en": "Berry",
      "shape": "strawberry",
      "color": "red"
    },
    {
      "id": "cheri",
      "zh": "樱樱",
      "en": "Cheri",
      "shape": "cherry",
      "color": "magenta"
    },
    {
      "id": "avo",
      "zh": "油油",
      "en": "Avo",
      "shape": "avocado",
      "color": "yellow"
    },
    {
      "id": "melo",
      "zh": "瓜瓜",
      "en": "Melo",
      "shape": "melon",
      "color": "red"
    },
    {
      "id": "pud",
      "zh": "布布",
      "en": "Pud",
      "shape": "pudding",
      "color": "yellow"
    },
    {
      "id": "toasty",
      "zh": "脆脆",
      "en": "Toasty",
      "shape": "toast",
      "color": "brown"
    },
    {
      "id": "scoop",
      "zh": "冰冰",
      "en": "Scoop",
      "shape": "icecream",
      "color": "pink"
    },
    {
      "id": "cuppy",
      "zh": "杯杯",
      "en": "Cuppy",
      "shape": "cupcake",
      "color": "pink"
    },
    {
      "id": "fry",
      "zh": "条条",
      "en": "Fry",
      "shape": "fries",
      "color": "yellow"
    },
    {
      "id": "candy",
      "zh": "糖糖",
      "en": "Candy",
      "shape": "candy",
      "color": "blue"
    },
    {
      "id": "patty",
      "zh": "堡堡",
      "en": "Patty",
      "shape": "burger",
      "color": "brown"
    },
    {
      "id": "twinkle",
      "zh": "亮亮",
      "en": "Twinkle",
      "shape": "star",
      "color": "yellow"
    },
    {
      "id": "luv",
      "zh": "心心",
      "en": "Luv",
      "shape": "heart",
      "color": "red"
    },
    {
      "id": "ember",
      "zh": "焰焰",
      "en": "Ember",
      "shape": "flame",
      "color": "orange"
    },
    {
      "id": "chime",
      "zh": "叮叮",
      "en": "Chime",
      "shape": "bell",
      "color": "violet"
    },
    {
      "id": "jelly",
      "zh": "水灵",
      "en": "Jelly",
      "shape": "ghost",
      "color": "orange"
    },
    {
      "id": "beep",
      "zh": "哔哔",
      "en": "Beep",
      "shape": "bot",
      "color": "cyan"
    },
    {
      "id": "luna",
      "zh": "露娜",
      "en": "Luna",
      "shape": "crescent",
      "color": "yellow"
    },
    {
      "id": "boba",
      "zh": "波波",
      "en": "Boba",
      "shape": "boba",
      "color": "brown"
    },
    {
      "id": "orbi",
      "zh": "环环",
      "en": "Orbi",
      "shape": "planet",
      "color": "violet"
    },
    {
      "id": "nook",
      "zh": "窝窝",
      "en": "Nook",
      "shape": "cottage",
      "color": "orange"
    },
    {
      "id": "chatty",
      "zh": "叨叨",
      "en": "Chatty",
      "shape": "chat",
      "color": "cyan"
    },
    {
      "id": "joy",
      "zh": "喜喜",
      "en": "Joy",
      "shape": "gift",
      "color": "magenta"
    },
    {
      "id": "lumi",
      "zh": "点点",
      "en": "Lumi",
      "shape": "bulb",
      "color": "yellow"
    },
    {
      "id": "finn",
      "zh": "鱼鱼",
      "en": "Finn",
      "shape": "fish",
      "color": "cyan"
    },
    {
      "id": "inky",
      "zh": "墨墨",
      "en": "Inky",
      "shape": "octopus",
      "color": "violet"
    },
    {
      "id": "roly",
      "zh": "噜噜",
      "en": "Roly",
      "shape": "seal",
      "color": "blue"
    },
    {
      "id": "puff",
      "zh": "鼓鼓",
      "en": "Puff",
      "shape": "puffer",
      "color": "green"
    },
    {
      "id": "miso",
      "zh": "喵喵",
      "en": "Miso",
      "shape": "cat",
      "color": "orange"
    },
    {
      "id": "hop",
      "zh": "跳跳",
      "en": "Hop",
      "shape": "bunny",
      "color": "magenta"
    },
    {
      "id": "bruno",
      "zh": "熊熊",
      "en": "Bruno",
      "shape": "bear",
      "color": "brown"
    },
    {
      "id": "chirp",
      "zh": "啾啾",
      "en": "Chirp",
      "shape": "chick",
      "color": "yellow"
    },
    {
      "id": "waddle",
      "zh": "摇摇",
      "en": "Waddle",
      "shape": "penguin",
      "color": "blue"
    },
    {
      "id": "oink",
      "zh": "哼哼",
      "en": "Oink",
      "shape": "pig",
      "color": "pink"
    },
    {
      "id": "rusty",
      "zh": "狐狐",
      "en": "Rusty",
      "shape": "fox",
      "color": "orange"
    },
    {
      "id": "leo",
      "zh": "狮狮",
      "en": "Leo",
      "shape": "lion",
      "color": "orange"
    },
    {
      "id": "hammy",
      "zh": "囤囤",
      "en": "Hammy",
      "shape": "hamster",
      "color": "orange"
    },
    {
      "id": "prickle",
      "zh": "扎扎",
      "en": "Prickle",
      "shape": "hedgehog",
      "color": "brown"
    },
    {
      "id": "koko",
      "zh": "抱抱",
      "en": "Koko",
      "shape": "koala",
      "color": "gray"
    },
    {
      "id": "flap",
      "zh": "扑扑",
      "en": "Flap",
      "shape": "bat",
      "color": "violet"
    },
    {
      "id": "kiki",
      "zh": "琪琪",
      "en": "Kiki",
      "shape": "bob",
      "color": "brown"
    },
    {
      "id": "maru",
      "zh": "丸丸",
      "en": "Maru",
      "shape": "topknot",
      "color": "pink"
    },
    {
      "id": "zip",
      "zh": "小刺",
      "en": "Zip",
      "shape": "spiky",
      "color": "blue"
    },
    {
      "id": "fuzz",
      "zh": "卷卷",
      "en": "Fuzz",
      "shape": "curly",
      "color": "green"
    },
    {
      "id": "lulu",
      "zh": "露露",
      "en": "Lulu",
      "shape": "twinbuns",
      "color": "violet"
    },
    {
      "id": "cinder",
      "zh": "红红",
      "en": "Cinder",
      "shape": "chunk",
      "color": "night"
    },
    {
      "id": "sooty",
      "zh": "烟烟",
      "en": "Sooty",
      "shape": "lump",
      "color": "night"
    },
    {
      "id": "ashy",
      "zh": "灰灰",
      "en": "Ashy",
      "shape": "fluff",
      "color": "night"
    }
  ]
} as const satisfies AoraThemeAlbum;

/** 七套主题 id 的字面量联合，用于选择器页签等需要穷举的地方 */
export type AoraThemeId = (typeof AORA_THEMES)[number]["id"];
export type AoraCoreAlbumId = typeof AORA_CORE_ALBUM.id;
/** 所有可选相册：七套主题 + 核心 roster */
export type AoraAlbumId = AoraThemeId | AoraCoreAlbumId;
export type AoraThemeAlbumSpec = (typeof AORA_THEMES)[number];
export type AoraAlbumSpec = AoraThemeAlbumSpec | typeof AORA_CORE_ALBUM;
