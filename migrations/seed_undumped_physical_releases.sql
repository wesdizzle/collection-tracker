-- ============================================================================
-- CURATED UNDUMPED PRESSED RETAIL RELEASES SEED (Option 2A)
-- Description: Supplies authoritative retail barcode + publisher metadata
--   (`source = 'curated_physical'`) strictly for verified physical tracked
--   commercial pressings absent from existing automated feeds after full sync.
--
-- Included releases (both platform_id = 49 Xbox One, USA):
--   1. Atari Flashback Classics Vol. 3 — UPC 742725911697 (Atari / AtGames)
--   2. Slime Rancher: Deluxe Edition — UPC 811949032300 (Skybound Games)
-- ============================================================================

INSERT INTO canonical_releases (
    platform_id,
    raw_title,
    normalized_title,
    region,
    variants,
    rom_name,
    rom_crc,
    serial_code,
    barcode,
    publisher,
    source
)
SELECT
    49,
    'Atari Flashback Classics Vol. 3',
    'flashbackclassicsvol3',
    'USA',
    NULL,
    NULL,
    NULL,
    NULL,
    '742725911697',
    'Atari / AtGames',
    'curated_physical'
WHERE NOT EXISTS (
    SELECT 1
    FROM canonical_releases cr
    WHERE cr.platform_id = 49
      AND cr.normalized_title = 'flashbackclassicsvol3'
      AND cr.source = 'curated_physical'
);

INSERT INTO canonical_releases (
    platform_id,
    raw_title,
    normalized_title,
    region,
    variants,
    rom_name,
    rom_crc,
    serial_code,
    barcode,
    publisher,
    source
)
SELECT
    49,
    'Slime Rancher: Deluxe Edition',
    'slimerancherdeluxe',
    'USA',
    'Deluxe Edition',
    NULL,
    NULL,
    NULL,
    '811949032300',
    'Skybound Games',
    'curated_physical'
WHERE NOT EXISTS (
    SELECT 1
    FROM canonical_releases cr
    WHERE cr.platform_id = 49
      AND cr.normalized_title = 'slimerancherdeluxe'
      AND cr.source = 'curated_physical'
);
