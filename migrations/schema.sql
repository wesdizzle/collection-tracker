-- Canonical Schema: migrations/schema.sql
-- Description: Declarative database schema, indexes, and base reference catalog (platforms and toy_series).

PRAGMA foreign_keys = ON;

-- ============================================================================
-- 1. CORE CATALOG & REFERENCE TABLES
-- ============================================================================

CREATE TABLE IF NOT EXISTS platforms (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL,
    brand TEXT,
    launch_date DATE,
    image_url TEXT,
    description TEXT,
    display_name TEXT,
    igdb_id INTEGER
);

CREATE TABLE IF NOT EXISTS toy_series (
    id TEXT PRIMARY KEY,
    line TEXT NOT NULL,
    name TEXT NOT NULL,
    sort_index INTEGER,
    UNIQUE (line, name)
);

-- Conceptual Tier: Platform Game (title x platform; optional igdb_id links cross-platform editions).
CREATE TABLE IF NOT EXISTS games (
    stable_id INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT,
    title TEXT NOT NULL,
    series TEXT,
    platform_id INTEGER,
    sort_index INTEGER,
    image_url TEXT,
    igdb_id INTEGER,
    summary TEXT,
    genres TEXT,
    region TEXT,
    collections TEXT,
    franchises TEXT,
    canonical_series TEXT,
    manually_verified INTEGER DEFAULT 0,
    metadata_json TEXT,
    igdb_url TEXT,
    barcode TEXT,
    bundle_parent_id INTEGER REFERENCES games (stable_id) ON DELETE SET NULL,
    bundle_disc_number INTEGER,
    version_parent_igdb_id INTEGER,
    version_title TEXT,
    retail_price INTEGER,
    retail_regular_price INTEGER,
    retail_discount_pct INTEGER,
    retail_on_sale INTEGER NOT NULL DEFAULT 0,
    retail_store TEXT,
    retail_url TEXT,
    retail_updated_at TEXT,
    FOREIGN KEY (platform_id) REFERENCES platforms (id)
);

-- Conceptual Tier: Canonical Authoritative Physical Media Metadata (No-Intro / Redump / Nintendo Revised).
CREATE TABLE IF NOT EXISTS canonical_releases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    platform_id INTEGER NOT NULL,
    raw_title TEXT NOT NULL,
    normalized_title TEXT NOT NULL,
    region TEXT,
    variants TEXT,
    rom_name TEXT,
    rom_crc TEXT,
    serial_code TEXT,
    barcode TEXT,
    publisher TEXT,
    notes TEXT,
    source TEXT NOT NULL DEFAULT 'dat',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    also_released_as TEXT,
    packin_host_normalized_title TEXT,
    redump_disc_id INTEGER,
    FOREIGN KEY (platform_id) REFERENCES platforms (id) ON DELETE CASCADE
);

-- Conceptual Tier: Physical Media (1 row per disc/cart/card). Retail Releases (SKUs) are grouped virtually by (game_id, region, variants, groupingKey) to avoid extra join hops and D1 write amplification.
CREATE TABLE IF NOT EXISTS game_releases (
    id TEXT PRIMARY KEY,
    game_id INTEGER NOT NULL REFERENCES games (stable_id) ON DELETE CASCADE,
    region TEXT,
    variants TEXT,
    rom_name TEXT,
    rom_crc TEXT,
    release_date TEXT,
    canonical_release_id INTEGER REFERENCES canonical_releases (id),
    barcode TEXT,
    also_released_as TEXT,
    image_url TEXT,
    verified_source TEXT,
    serial_code TEXT,
    canonical_title TEXT,
    publisher TEXT,
    notes TEXT
);

CREATE TABLE IF NOT EXISTS toys (
    stable_id INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT UNIQUE,
    name TEXT NOT NULL,
    line TEXT,
    series_id TEXT,
    release_date DATE,
    sort_index INTEGER,
    image_url TEXT,
    amiibo_id TEXT,
    metadata_json TEXT,
    verified BOOLEAN DEFAULT 0,
    scl_url TEXT,
    region TEXT,
    type TEXT,
    series TEXT,
    retail_price INTEGER,
    retail_regular_price INTEGER,
    retail_discount_pct INTEGER,
    retail_on_sale INTEGER NOT NULL DEFAULT 0,
    retail_store TEXT,
    retail_url TEXT,
    retail_updated_at TEXT,
    FOREIGN KEY (series_id) REFERENCES toy_series (id)
);

CREATE TABLE IF NOT EXISTS toy_game_compatibility (
    toy_stable_id INTEGER NOT NULL,
    game_stable_id INTEGER NOT NULL,
    can_read INTEGER NOT NULL DEFAULT 0,
    can_write INTEGER NOT NULL DEFAULT 0,
    description TEXT,
    PRIMARY KEY (toy_stable_id, game_stable_id),
    FOREIGN KEY (toy_stable_id) REFERENCES toys (stable_id),
    FOREIGN KEY (game_stable_id) REFERENCES games (stable_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS ignored_items (
    id TEXT PRIMARY KEY
);

-- ============================================================================
-- 2. MULTI-USER, JOURNAL & PUSH TABLES
-- ============================================================================

CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    oidc_sub TEXT,
    is_public INTEGER NOT NULL DEFAULT 0 CHECK (is_public IN (0, 1)),
    home_region TEXT NOT NULL DEFAULT 'USA',
    display_name TEXT,
    bio TEXT,
    auto_track_series_on_add INTEGER NOT NULL DEFAULT 1 CHECK (auto_track_series_on_add IN (0, 1)),
    auto_seek_release_scope TEXT NOT NULL DEFAULT 'one_per_game' CHECK (auto_seek_release_scope IN ('one_per_game', 'unique_media', 'all_releases')),
    auto_seek_region_scope TEXT NOT NULL DEFAULT 'home' CHECK (auto_seek_region_scope IN ('home', 'any')),
    track_individual_media INTEGER NOT NULL DEFAULT 0 CHECK (track_individual_media IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS user_tracking_rules (
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    rule_type TEXT NOT NULL CHECK (rule_type IN ('series', 'platform', 'toy_line', 'toy_series')),
    match_value TEXT NOT NULL,
    target_status INTEGER NOT NULL DEFAULT 2,
    region_scope TEXT NOT NULL DEFAULT 'home' CHECK (region_scope IN ('home', 'any')),
    is_ignored INTEGER NOT NULL DEFAULT 0 CHECK (is_ignored IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, rule_type, match_value)
) WITHOUT ROWID;

-- Conceptual Tier: Per-user Retail Release (SKU) & Physical Media state. ownership_status/has_case/has_manual sync across sibling media rows of a SKU; has_media tracks each disc/cart individually.
CREATE TABLE IF NOT EXISTS user_game_releases (
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    release_id TEXT NOT NULL REFERENCES game_releases (id) ON DELETE CASCADE,
    ownership_status INTEGER NOT NULL DEFAULT 0,
    has_media INTEGER NOT NULL DEFAULT 0,
    has_case INTEGER NOT NULL DEFAULT 0,
    has_manual INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, release_id)
) WITHOUT ROWID;

-- Conceptual Tier: Per-user Platform Game play tracking (play_status, queued).
CREATE TABLE IF NOT EXISTS user_games (
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    game_id INTEGER NOT NULL REFERENCES games (stable_id) ON DELETE CASCADE,
    play_status INTEGER NOT NULL DEFAULT 0,
    queued INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, game_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS user_toys (
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    toy_id TEXT NOT NULL REFERENCES toys (id) ON DELETE CASCADE,
    ownership_status INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, toy_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS journal_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    release_id TEXT REFERENCES game_releases (id) ON DELETE CASCADE,
    toy_id TEXT REFERENCES toys (id) ON DELETE CASCADE,
    purchase_date TEXT,
    is_approximate_date INTEGER NOT NULL DEFAULT 0 CHECK (is_approximate_date IN (0, 1)),
    price_paid REAL,
    merchant TEXT,
    gifted_by TEXT,
    receipt_url TEXT,
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (
        (release_id IS NOT NULL AND toy_id IS NULL)
        OR (release_id IS NULL AND toy_id IS NOT NULL)
    )
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    preferences_json TEXT NOT NULL DEFAULT '{}',
    user_agent TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS price_query_overrides (
    item_type TEXT NOT NULL CHECK (item_type IN ('game', 'toy')),
    item_id TEXT NOT NULL,
    custom_query TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (item_type, item_id)
) WITHOUT ROWID;

-- ============================================================================
-- 3. INDEXES
-- ============================================================================

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_oidc_sub ON users(oidc_sub) WHERE oidc_sub IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_games_id ON games (id);
CREATE INDEX IF NOT EXISTS idx_games_igdb_id ON games(igdb_id) WHERE igdb_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_games_unique_platform_igdb
    ON games (platform_id, igdb_id)
    WHERE igdb_id IS NOT NULL AND bundle_parent_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_games_version_parent_igdb_id
    ON games (version_parent_igdb_id)
    WHERE version_parent_igdb_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_games_platform_id ON games (platform_id);
CREATE INDEX IF NOT EXISTS idx_games_canonical_series ON games (canonical_series);
CREATE INDEX IF NOT EXISTS idx_games_bundle_parent ON games (bundle_parent_id);
CREATE INDEX IF NOT EXISTS idx_games_retail_on_sale ON games (retail_on_sale);
CREATE INDEX IF NOT EXISTS idx_games_title_nocase ON games (title COLLATE NOCASE);

CREATE INDEX IF NOT EXISTS idx_canonical_normalized_title ON canonical_releases (normalized_title);
CREATE INDEX IF NOT EXISTS idx_canonical_platform_norm ON canonical_releases (platform_id, normalized_title);
CREATE INDEX IF NOT EXISTS idx_canonical_releases_packin_host
    ON canonical_releases (platform_id, packin_host_normalized_title)
    WHERE packin_host_normalized_title IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_canonical_rom_name ON canonical_releases (rom_name);
CREATE UNIQUE INDEX IF NOT EXISTS idx_canonical_unique_crc
    ON canonical_releases (platform_id, UPPER(rom_crc))
    WHERE rom_crc IS NOT NULL AND rom_crc != '';

CREATE INDEX IF NOT EXISTS idx_game_releases_canonical_release_id ON game_releases (canonical_release_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_game_releases_unique_canonical
    ON game_releases (game_id, canonical_release_id)
    WHERE canonical_release_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_game_releases_game_id ON game_releases (game_id);
CREATE INDEX IF NOT EXISTS idx_game_releases_release_date ON game_releases (release_date);
CREATE INDEX IF NOT EXISTS idx_game_releases_rom_crc
    ON game_releases (rom_crc)
    WHERE rom_crc IS NOT NULL AND rom_crc != '';
CREATE INDEX IF NOT EXISTS idx_game_releases_rom_name ON game_releases (rom_name);
CREATE UNIQUE INDEX IF NOT EXISTS idx_game_releases_unique_crc
    ON game_releases (game_id, UPPER(rom_crc))
    WHERE rom_crc IS NOT NULL AND rom_crc != '';

CREATE INDEX IF NOT EXISTS idx_toys_amiibo_id ON toys (amiibo_id);
CREATE INDEX IF NOT EXISTS idx_toys_line ON toys (line);
CREATE INDEX IF NOT EXISTS idx_toys_name_nocase ON toys (name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_toys_series_id ON toys (series_id);

CREATE INDEX IF NOT EXISTS idx_tgc_game_stable_id ON toy_game_compatibility (game_stable_id);

CREATE INDEX IF NOT EXISTS idx_ugr_release ON user_game_releases (release_id);
CREATE INDEX IF NOT EXISTS idx_ug_game ON user_games (game_id);
CREATE INDEX IF NOT EXISTS idx_ut_toy ON user_toys (toy_id);
CREATE INDEX IF NOT EXISTS idx_journal_user ON journal_entries (user_id);
CREATE INDEX IF NOT EXISTS idx_journal_release ON journal_entries (release_id);
CREATE INDEX IF NOT EXISTS idx_journal_toy ON journal_entries (toy_id);
CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subscriptions (user_id);

-- ============================================================================
-- 4. BASE REFERENCE CATALOG (PLATFORMS & TOY SERIES)
-- ============================================================================

INSERT OR IGNORE INTO platforms (id, name, brand, launch_date, image_url, description, display_name, igdb_id) VALUES
  (1, '3DO Interactive Multiplayer', '3DO', '1993-10-04', NULL, NULL, '3DO Interactive Multiplayer', 50),
  (2, 'Atari 2600', 'Atari', '1977-09-11', NULL, NULL, 'Atari 2600', 59),
  (3, 'Atari 5200', 'Atari', '1982-01-01', NULL, NULL, 'Atari 5200', 66),
  (4, 'Atari 7800', 'Atari', '1986-05-01', NULL, NULL, 'Atari 7800', 60),
  (5, 'Atari Lynx', 'Atari', '1989-09-01', NULL, NULL, 'Atari Lynx', 61),
  (6, 'Atari Jaguar', 'Atari', '1993-11-23', NULL, NULL, 'Atari Jaguar', 62),
  (7, 'ColecoVision', 'Coleco', '1982-08-01', NULL, NULL, 'ColecoVision', 68),
  (8, 'Intellivision', 'Intellivision', '1979-01-01', NULL, NULL, 'Intellivision', 67),
  (9, 'Neo Geo AES', 'Neo Geo', '1991-07-01', NULL, NULL, 'Neo Geo AES', 80),
  (10, 'Neo Geo CD', 'Neo Geo', '1994-09-09', NULL, NULL, 'Neo Geo CD', 136),
  (11, 'Neo Geo Pocket Color', 'Neo Geo', '1999-03-19', NULL, NULL, 'Neo Geo Pocket Color', 120),
  (12, 'Neo Geo X', 'Neo Geo', '2012-12-18', NULL, NULL, 'Neo Geo X', 377),
  (13, 'Nintendo Entertainment System', 'Nintendo', '1983-07-15', NULL, NULL, 'Nintendo Entertainment System / Famicom', 18),
  (14, 'Game Boy', 'Nintendo', '1989-04-21', NULL, NULL, 'Game Boy', 33),
  (15, 'Super Nintendo Entertainment System', 'Nintendo', '1990-11-21', NULL, NULL, 'Super Nintendo Entertainment System / Super Famicom', 19),
  (16, 'Virtual Boy', 'Nintendo', '1995-07-21', NULL, NULL, 'Virtual Boy', 87),
  (17, 'Nintendo 64', 'Nintendo', '1996-06-23', NULL, NULL, 'Nintendo 64', 4),
  (18, 'Game Boy Color', 'Nintendo', '1998-10-21', NULL, NULL, 'Game Boy Color', 22),
  (19, 'Game Boy Advance', 'Nintendo', '2001-03-21', NULL, NULL, 'Game Boy Advance', 24),
  (20, 'Nintendo GameCube', 'Nintendo', '2001-09-14', NULL, NULL, 'Nintendo GameCube', 21),
  (21, 'Nintendo DS', 'Nintendo', '2004-11-21', NULL, NULL, 'Nintendo DS', 20),
  (22, 'Wii', 'Nintendo', '2006-11-19', NULL, NULL, 'Wii', 5),
  (23, 'Nintendo 3DS', 'Nintendo', '2011-02-26', NULL, NULL, 'Nintendo 3DS', 37),
  (24, 'Wii U', 'Nintendo', '2012-11-18', NULL, NULL, 'Wii U', 41),
  (25, 'New Nintendo 3DS', 'Nintendo', '2014-10-11', NULL, NULL, 'New Nintendo 3DS', 137),
  (26, 'Nintendo Switch', 'Nintendo', '2017-03-03', NULL, NULL, 'Nintendo Switch', 130),
  (27, 'Nintendo Switch 2', 'Nintendo', '2025-06-05', NULL, NULL, 'Nintendo Switch 2', 508),
  (28, 'Philips CD-i', 'Philips', '1991-12-03', NULL, NULL, 'Philips CD-i', 117),
  (29, 'PlayStation', 'PlayStation', '1994-12-03', NULL, NULL, 'PlayStation', 7),
  (30, 'PlayStation 2', 'PlayStation', '2000-03-04', NULL, NULL, 'PlayStation 2', 8),
  (31, 'PlayStation Portable', 'PlayStation', '2004-12-12', NULL, NULL, 'PlayStation Portable', 38),
  (32, 'PlayStation 3', 'PlayStation', '2006-11-11', NULL, NULL, 'PlayStation 3', 9),
  (33, 'PlayStation Vita', 'PlayStation', '2011-12-17', NULL, NULL, 'PlayStation Vita', 46),
  (34, 'PlayStation 4', 'PlayStation', '2013-11-15', NULL, NULL, 'PlayStation 4', 48),
  (35, 'PlayStation 5', 'PlayStation', '2020-11-12', NULL, NULL, 'PlayStation 5', 167),
  (36, 'Sega Master System', 'Sega', '1985-10-20', NULL, NULL, 'Sega Master System', 64),
  (37, 'Sega Genesis', 'Sega', '1988-10-29', NULL, NULL, 'Genesis / Mega Drive', 29),
  (38, 'Sega Game Gear', 'Sega', '1990-10-06', NULL, NULL, 'Sega Game Gear', 35),
  (39, 'Sega CD', 'Sega', '1991-12-12', NULL, NULL, 'Sega CD / Mega-CD', 78),
  (40, 'Sega Pico', 'Sega', '1993-06-26', NULL, NULL, 'Sega Pico', 339),
  (41, 'Sega 32X', 'Sega', '1994-11-21', NULL, NULL, 'Sega 32X', 30),
  (42, 'Sega Saturn', 'Sega', '1994-11-22', NULL, NULL, 'Sega Saturn', 32),
  (43, 'Dreamcast', 'Sega', '1998-11-27', NULL, NULL, 'Dreamcast', 23),
  (44, 'Game.com', 'Tiger Electronics', '1997-08-01', NULL, NULL, 'Game.com', 379),
  (45, 'TurboGrafx-16', 'TurboGrafx', '1987-10-30', NULL, NULL, 'TurboGrafx-16 / PC Engine', 86),
  (46, 'TurboGrafx CD', 'TurboGrafx', '1988-12-04', NULL, NULL, 'TurboGrafx CD / PC Engine CD', 150),
  (47, 'Xbox', 'Xbox', '2001-11-15', NULL, NULL, 'Xbox', 11),
  (48, 'Xbox 360', 'Xbox', '2005-11-22', NULL, NULL, 'Xbox 360', 12),
  (49, 'Xbox One', 'Xbox', '2013-11-22', NULL, NULL, 'Xbox One', 49),
  (50, 'Xbox Series X', 'Xbox', '2020-11-10', NULL, NULL, 'Xbox Series X', 169),
  (54, 'Famicom Disk System', 'Nintendo', '1986-02-21', NULL, NULL, 'Famicom Disk System', 51),
  (55, 'Nintendo 64DD', 'Nintendo', '1999-12-01', NULL, NULL, 'Nintendo 64DD', 416),
  (56, 'WonderSwan', 'Bandai', '1999-03-04', NULL, NULL, 'WonderSwan', 57),
  (57, 'WonderSwan Color', 'Bandai', '2000-12-09', NULL, NULL, 'WonderSwan Color', 123),
  (58, 'Pokémon mini', 'Nintendo', '2001-11-16', NULL, NULL, 'Pokémon mini', 166),
  (59, 'Evercade', 'Blaze', '2020-05-22', NULL, NULL, 'Evercade', 309),
  (60, 'Amiga CD32', 'Commodore', '1993-09-17', NULL, NULL, 'Amiga CD32', 114),
  (61, 'Magnavox Odyssey 2', 'Magnavox', '1978-12-01', NULL, NULL, 'Magnavox Odyssey² / Videopac', 133),
  (62, 'Vectrex', 'GCE', '1982-11-01', NULL, NULL, 'Vectrex', 70),
  (63, 'SG-1000', 'Sega', '1983-07-15', NULL, NULL, 'SG-1000', 84),
  (64, 'PC-FX', 'NEC', '1994-12-23', NULL, NULL, 'PC-FX', 274),
  (65, 'Fairchild Channel F', 'Fairchild', '1976-11-01', NULL, NULL, 'Fairchild Channel F', 127),
  (66, 'Bally Astrocade', 'Bally', '1978-04-01', NULL, NULL, 'Bally Astrocade', 91),
  (67, 'Emerson Arcadia 2001', 'Emerson', '1982-05-01', NULL, NULL, 'Arcadia 2001', 473),
  (68, 'Watara Supervision', 'Watara', '1992-01-01', NULL, NULL, 'Watara Supervision', 415),
  (69, 'Commodore CDTV', 'Commodore', '1991-03-01', NULL, NULL, 'Commodore CDTV', 158),
  (70, 'Bandai Playdia', 'Bandai', '1994-09-23', NULL, NULL, 'Bandai Playdia', 308),
  (71, 'Super Cassette Vision', 'Epoch', '1984-07-17', NULL, NULL, 'Super Cassette Vision', 376),
  (72, 'Apple Bandai Pippin', 'Apple', '1996-03-28', NULL, NULL, 'Apple Bandai Pippin', 476),
  (73, 'Mega Duck', 'Welback', '1993-01-01', NULL, NULL, 'Mega Duck / Cougar Boy', 408),
  (74, 'Gizmondo', 'Tiger Telematics', '2005-03-19', NULL, NULL, 'Gizmondo', 474),
  (75, 'VM Labs Nuon', 'VM Labs', '2000-07-01', NULL, NULL, 'NUON', 122),
  (76, 'Casio Loopy', 'Casio', '1995-10-19', NULL, NULL, 'Casio Loopy', 380);

INSERT OR IGNORE INTO toy_series (id, line, name, sort_index) VALUES
  ('amiibo-animal-crossing', 'amiibo', 'Animal Crossing', NULL),
  ('amiibo-chibi-robo', 'amiibo', 'Chibi-Robo', NULL),
  ('amiibo-dark-souls', 'amiibo', 'Dark Souls', NULL),
  ('amiibo-diablo', 'amiibo', 'Diablo', NULL),
  ('amiibo-donkey-kong', 'amiibo', 'Donkey Kong', NULL),
  ('amiibo-fire-emblem', 'amiibo', 'Fire Emblem', NULL),
  ('amiibo-kirby', 'amiibo', 'Kirby', NULL),
  ('amiibo-the-legend-of-zelda', 'amiibo', 'The Legend of Zelda', NULL),
  ('amiibo-mega-man', 'amiibo', 'Mega Man', NULL),
  ('amiibo-metroid', 'amiibo', 'Metroid', NULL),
  ('amiibo-monster-hunter', 'amiibo', 'Monster Hunter', NULL),
  ('amiibo-pikmin', 'amiibo', 'Pikmin', NULL),
  ('amiibo-pok-mon', 'amiibo', 'Pokémon', NULL),
  ('amiibo-shovel-knight', 'amiibo', 'Shovel Knight', NULL),
  ('amiibo-splatoon', 'amiibo', 'Splatoon', NULL),
  ('amiibo-street-fighter', 'amiibo', 'Street Fighter', NULL),
  ('amiibo-super-mario', 'amiibo', 'Super Mario', NULL),
  ('amiibo-super-mario-bros-30th-anniversary', 'amiibo', 'Super Mario Bros. 30th Anniversary', NULL),
  ('amiibo-super-smash-bros', 'amiibo', 'Super Smash Bros.', NULL),
  ('amiibo-xenoblade-chronicles', 'amiibo', 'Xenoblade Chronicles', NULL),
  ('amiibo-yoshi-s-wolly-world', 'amiibo', 'Yoshi''s Wolly World', NULL),
  ('skylanders-spyro-s-adventure', 'Skylanders', 'Spyro''s Adventure', 1),
  ('skylanders-giants', 'Skylanders', 'Giants', 2),
  ('skylanders-swap-force', 'Skylanders', 'Swap Force', 3),
  ('skylanders-trap-team', 'Skylanders', 'Trap Team', 4),
  ('skylanders-superchargers', 'Skylanders', 'SuperChargers', 5),
  ('skylanders-imaginators', 'Skylanders', 'Imaginators', 6),
  ('skylanders-eon-s-elite', 'Skylanders', 'Eon''s Elite', 100),
  ('starlink-battle-for-atlas', 'Starlink', 'Battle for Atlas', NULL),
  ('amiibo-mario-sports-superstars', 'amiibo', 'Mario Sports Superstars', NULL),
  ('amiibo-boxboy', 'amiibo', 'BoxBoy!', NULL),
  ('amiibo-yu-gi-oh', 'amiibo', 'Yu-Gi-Oh!', NULL),
  ('amiibo-super-nintendo-world', 'amiibo', 'Super Nintendo World', NULL),
  ('amiibo-kellogs', 'amiibo', 'Kellogs', NULL),
  ('amiibo-power-pros', 'amiibo', 'Power Pros', NULL),
  ('amiibo-pragmata', 'amiibo', 'Pragmata', NULL),
  ('amiibo-super-mario-bros', 'amiibo', 'Super Mario Bros.', NULL),
  ('amiibo-my-mario-wooden-blocks', 'amiibo', 'My Mario Wooden Blocks', NULL),
  ('amiibo-kirby-air-riders', 'amiibo', 'Kirby Air Riders', NULL),
  ('amiibo-pokemon', 'amiibo', 'Pokemon', NULL),
  ('amiibo-street-fighter-6', 'amiibo', 'Street Fighter 6', NULL);
