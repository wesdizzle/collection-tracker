import { describe, expect, it } from 'vitest';
import {
  buildStorefrontCanonicalCandidate,
  classifyStorefrontProduct,
  cleanStorefrontTitle,
  decodeHtmlEntities,
  isCanonicalNoiseTitle,
  isPositiveGameProductType,
  isStandaloneToyListingFromInput,
  isStorefrontNonGameOrMultiBoxBundle,
  normalizeStoreManufacturer,
  resolveStorefrontPublisher,
  StorefrontProductInput,
  StorefrontProductKind,
  stripAmbiguousChoiceEdition,
} from './storefront_classifier.js';
import { normalizeTitleForMatching } from './title_matching.js';

interface GoldenCorpusCase {
  label: string;
  input: StorefrontProductInput;
  expectedKind: StorefrontProductKind;
  expectedPhysicalGame: boolean;
  expectedDecisionBasis?: 'structured' | 'regex_fallback';
  expectedBudgetReprint?: boolean;
  expectedBudgetBasis?: 'structured' | 'regex_fallback' | 'none';
  expectedRegion?: string | null;
  expectedRegionBasis?: 'structured' | 'regex_fallback' | 'default';
  expectedCondition?: 'new' | 'used' | null;
  expectedPublisher?: string | null;
  expectedManufacturer?: string | null;
}

const GOLDEN_CORPUS: GoldenCorpusCase[] = [
  // =========================================================================
  // 1. Game Over Videogames (Shopify -PLAT:NEW / -PLAT:USED / -PLAT:HW / -ACC)
  // =========================================================================
  {
    label: 'Game Over XB1 new game',
    input: {
      store: 'Game Over Videogames',
      title: 'Halo Infinite - Xbox One',
      productType: '-XB1:NEW',
      tags: ['Xbox One'],
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedCondition: 'new',
    expectedPublisher: null,
  },
  {
    label: 'Game Over XB1 used game',
    input: {
      store: 'Game Over Videogames',
      title: 'Forza Horizon 4 - Xbox One',
      productType: '-XB1:USED',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedCondition: 'used',
    expectedPublisher: null,
  },
  {
    label: 'Game Over PS4 used game',
    input: {
      store: 'Game Over Videogames',
      title: 'Bloodborne - PlayStation 4',
      productType: '-PS4:USED',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedCondition: 'used',
    expectedPublisher: null,
  },
  {
    label: 'Game Over NSW new game',
    input: {
      store: 'Game Over Videogames',
      title: 'Metroid Dread - Nintendo Switch',
      productType: '-NSW:NEW',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedCondition: 'new',
    expectedPublisher: null,
  },
  {
    label: 'Game Over PS5 used game',
    input: {
      store: 'Game Over Videogames',
      title: 'Returnal - PlayStation 5',
      productType: '-PS5:USED',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedCondition: 'used',
    expectedPublisher: null,
  },
  {
    label: 'Game Over false-positive title with New Order on USED productType',
    input: {
      store: 'Game Over Videogames',
      title: 'Wolfenstein: The New Order',
      productType: '-PS4:USED',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedCondition: 'used',
    expectedPublisher: null,
  },
  {
    label: 'Game Over false-positive title with The Complete Adventure',
    input: {
      store: 'Game Over Videogames',
      title: 'Minecraft: Story Mode - The Complete Adventure',
      productType: '-NSW:USED',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedCondition: 'used',
  },
  {
    label: 'Game Over Air Traffic Controller negative-lookbehind game',
    input: {
      store: 'Game Over Videogames',
      title: 'I am an Air Traffic Controller: Airport Hero Haneda',
      productType: '-NSW:NEW',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedCondition: 'new',
  },
  {
    label: 'Game Over La Dolce Vita title safety',
    input: {
      store: 'Game Over Videogames',
      title: 'La Dolce Vita: Mystery Adventure',
      productType: '-NSW:NEW',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'Game Over X360 CIB game',
    input: {
      store: 'Game Over Videogames',
      title: 'Lost Odyssey',
      productType: '-X360:CIB',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'Game Over Wii U GAMES token',
    input: {
      store: 'Game Over Videogames',
      title: 'Xenoblade Chronicles X',
      productType: '-WIIU:GAMES',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'Game Over XB1 hardware token',
    input: {
      store: 'Game Over Videogames',
      title: 'Xbox One S 1TB Console',
      productType: '-XB1:HW',
    },
    expectedKind: 'hardware',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'Game Over PS4 hardware token',
    input: {
      store: 'Game Over Videogames',
      title: 'PlayStation 4 Slim 500GB System',
      productType: '-PS4:HARDWARE',
    },
    expectedKind: 'hardware',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'Game Over NSW hardware token',
    input: {
      store: 'Game Over Videogames',
      title: 'Nintendo Switch OLED Console - White',
      productType: '-NSW:HW',
    },
    expectedKind: 'hardware',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'Game Over XB1 accessory token',
    input: {
      store: 'Game Over Videogames',
      title: 'Xbox One Wireless Controller - Black',
      productType: '-XB1:ACC',
    },
    expectedKind: 'accessory',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'Game Over PS4 accessory token',
    input: {
      store: 'Game Over Videogames',
      title: 'DualShock 4 Charging Station',
      productType: '-PS4:ACCESSORIES',
    },
    expectedKind: 'accessory',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'Game Over NSW accessory token',
    input: {
      store: 'Game Over Videogames',
      title: 'Joy-Con Grip - Black',
      productType: '-NSW:ACC',
    },
    expectedKind: 'accessory',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'Game Over supplies token',
    input: {
      store: 'Game Over Videogames',
      title: 'Nintendo Switch Replacement Case',
      productType: '-NSW:SUPPLIES',
    },
    expectedKind: 'supplies',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'Game Over game prefix hiding demo disc',
    input: {
      store: 'Game Over Videogames',
      title: 'PlayStation Underground Demo Disc',
      productType: '-PS2:USED',
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'regex_fallback',
  },
  {
    label: 'Game Over game prefix hiding digital download code',
    input: {
      store: 'Game Over Videogames',
      title: 'Fortnite Minty Legends Pack - Digital Download Code',
      productType: '-NSW:NEW',
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'regex_fallback',
  },
  {
    label: 'Game Over game prefix hiding loose cart only',
    input: {
      store: 'Game Over Videogames',
      title: 'Pokemon Emerald (Cart Only)',
      productType: '-GBA:USED',
    },
    expectedKind: 'incomplete_loose',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'regex_fallback',
  },
  {
    label: 'Game Over loose disc only',
    input: {
      store: 'Game Over Videogames',
      title: 'Rule of Rose - Disc Only',
      productType: '-PS2:USED',
    },
    expectedKind: 'incomplete_loose',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'regex_fallback',
  },
  {
    label: 'Game Over multi-box collector bundle',
    input: {
      store: 'Game Over Videogames',
      title: 'Holiday 2025 Collector Bundle',
      productType: '-NSW:NEW',
    },
    expectedKind: 'multi_box_bundle',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'regex_fallback',
  },
  {
    label: 'Game Over case only rejected despite NEW prefix',
    input: {
      store: 'Game Over Videogames',
      title: 'Official Switch Replacement Case Only',
      productType: '-NSW:NEW',
    },
    expectedKind: 'incomplete_loose',
    expectedPhysicalGame: false,
  },

  // =========================================================================
  // 2. VGP / VideoGamesPlus (Shopify generic console product_type + tags)
  // =========================================================================
  {
    label: 'VGP standard PS5 game',
    input: {
      store: 'VGP',
      title: 'Elden Ring - PS5',
      productType: 'PS5',
      tags: ['Launch Edition', 'Action RPG'],
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedPublisher: null,
    expectedBudgetReprint: false,
  },
  {
    label: 'VGP PS4 PlayStation Hits via structured tag',
    input: {
      store: 'VGP',
      title: 'Horizon Zero Dawn: Complete Edition - PS4',
      productType: 'PS4',
      tags: ['PLAYSTATION HITS', 'Open World'],
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedBudgetReprint: true,
    expectedBudgetBasis: 'structured',
    expectedPublisher: null,
  },
  {
    label: 'VGP PS4 PlayStation Essentials via structured tag',
    input: {
      store: 'VGP',
      title: 'Uncharted: The Nathan Drake Collection',
      productType: 'PS4',
      tags: ['PlayStation Essentials'],
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedBudgetReprint: true,
    expectedBudgetBasis: 'structured',
  },
  {
    label: 'VGP Switch Nintendo Selects via structured tag',
    input: {
      store: 'VGP',
      title: 'Super Mario 3D World',
      productType: 'Switch',
      tags: ['Nintendo Selects'],
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedBudgetReprint: true,
    expectedBudgetBasis: 'structured',
  },
  {
    label: 'VGP European Import via tag',
    input: {
      store: 'VGP',
      title: 'Tsukihime: A Piece of Blue Glass Moon - PS4',
      productType: 'PS4',
      tags: ['European Import', 'Visual Novel'],
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedRegion: 'Europe',
    expectedRegionBasis: 'structured',
    expectedPublisher: null,
  },
  {
    label: 'VGP Japanese Import via tag',
    input: {
      store: 'VGP',
      title: 'Espgaluda II - Switch',
      productType: 'Switch',
      tags: ['Japanese Import', 'Shmup'],
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedRegion: 'Japan',
    expectedRegionBasis: 'structured',
  },
  {
    label: 'VGP Asian English via tag',
    input: {
      store: 'VGP',
      title: 'Super Robot Wars 30 - Switch',
      productType: 'Switch',
      tags: ['Asian English', 'SRPG'],
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedRegion: 'Asia',
    expectedRegionBasis: 'structured',
  },
  {
    label: 'VGP USA structured tag overrides hint',
    input: {
      store: 'VGP',
      title: 'Atelier Yumia - PS5',
      productType: 'PS5',
      tags: ['USA', 'JRPG'],
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedRegion: 'USA',
    expectedRegionBasis: 'structured',
  },
  {
    label: 'VGP explicit Accessories productType',
    input: {
      store: 'VGP',
      title: '8BitDo Ultimate 2.4G Wireless Controller',
      productType: 'Accessories',
      tags: ['Switch'],
    },
    expectedKind: 'accessory',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'VGP generic Switch productType with Controller tag',
    input: {
      store: 'VGP',
      title: 'Split Pad Compact - Pikachu & Mimikyu',
      productType: 'Switch',
      tags: ['Controller', 'Hori'],
    },
    expectedKind: 'accessory',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'VGP generic PS5 productType with Soundtrack tag',
    input: {
      store: 'VGP',
      title: 'Stellar Blade Original Score Vinyl',
      productType: 'PS5',
      tags: ['Vinyl', 'Soundtrack'],
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'VGP Hori Piranha Plant Camera rejected by title fallback',
    input: {
      store: 'VGP',
      title: 'HORI Piranha Plant Camera for Nintendo Switch 2',
      productType: 'Switch 2',
      tags: ['Switch 2'],
    },
    expectedKind: 'accessory',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'regex_fallback',
  },
  {
    label: 'VGP USB-C Camera rejected by title fallback',
    input: {
      store: 'VGP',
      title: 'USB-C Camera for Nintendo Switch 2',
      productType: 'Switch 2',
    },
    expectedKind: 'accessory',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'regex_fallback',
  },
  {
    label: 'VGP Console skin rejected',
    input: {
      store: 'VGP',
      title: 'Official PlayStation 5 Console Skin - Cobalt',
      productType: 'PS5',
    },
    expectedKind: 'hardware',
    expectedPhysicalGame: false,
  },
  {
    label: 'VGP Consoles productType rejected',
    input: {
      store: 'VGP',
      title: 'Analogue Pocket Console - Black',
      productType: 'Consoles',
    },
    expectedKind: 'hardware',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'VGP Monitor Test Equipment rejected',
    input: {
      store: 'VGP',
      title: 'RetroRGB 240p Monitor Test Box',
      productType: 'Accessories',
    },
    expectedKind: 'accessory',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'VGP Controller Tester rejected even under generic console type',
    input: {
      store: 'VGP',
      title: 'GamePad Controller Tester Utility Cart',
      productType: 'SNES',
    },
    expectedKind: 'accessory',
    expectedPhysicalGame: false,
  },
  {
    label: 'VGP Pre-Owned tag sets condition used',
    input: {
      store: 'VGP',
      title: 'Persona 5 Strikers - Switch',
      productType: 'Switch',
      tags: ['Pre-Owned'],
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedCondition: 'used',
  },
  {
    label: 'VGP Collectible card game tag rejected',
    input: {
      store: 'VGP',
      title: 'Final Fantasy TCG Booster Box Opus 22',
      productType: 'TCG',
      tags: ['Trading Cards'],
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'VGP Book Hardcover title rejected even with PS4 type',
    input: {
      store: 'VGP',
      title: 'The Art of Bloodborne (Hardcover)',
      productType: 'PS4',
    },
    expectedKind: 'accessory',
    expectedPhysicalGame: false,
  },
  {
    label: 'VGP Switch 2 game passes cleanly',
    input: {
      store: 'VGP',
      title: 'Mario Kart World - Nintendo Switch 2',
      productType: 'Switch 2',
      tags: ['Pre-Order', 'NEW'],
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedCondition: 'new',
    expectedPublisher: null,
  },
  {
    label: 'VGP Box & Contents Only (No Game) rejected',
    input: {
      store: 'VGP',
      title: 'Baldur Gate 3 Collector Box & Contents (No Game)',
      productType: 'PS5',
    },
    expectedKind: 'incomplete_loose',
    expectedPhysicalGame: false,
  },

  // =========================================================================
  // 3. J&L Game (Shopify `Video Games` + structured condition/region tags)
  // =========================================================================
  {
    label: 'J&L Game NEW USA Switch release',
    input: {
      store: 'J&L Game',
      title: 'Xenoblade Chronicles X: Definitive Edition - Nintendo Switch',
      productType: 'Video Games',
      tags: ['NEW', 'USA', 'Nintendo Switch'],
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedCondition: 'new',
    expectedRegion: 'USA',
    expectedRegionBasis: 'structured',
    expectedPublisher: null,
  },
  {
    label: 'J&L Game Pre-Owned Japanese Import PS4 release',
    input: {
      store: 'J&L Game',
      title: 'DoDonPachi DaiOuJou Re:Incarnation - PlayStation 4',
      productType: 'Video Games',
      tags: ['Pre-Owned', 'Japanese Import', 'PS4'],
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedCondition: 'used',
    expectedRegion: 'Japan',
    expectedRegionBasis: 'structured',
    expectedPublisher: null,
  },
  {
    label: 'J&L Game NEW European Import PS5 release',
    input: {
      store: 'J&L Game',
      title: 'Broken Sword: Shadow of the Templars Reforged - PS5',
      productType: 'Video Games',
      tags: ['NEW', 'European Import'],
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedCondition: 'new',
    expectedRegion: 'Europe',
    expectedRegionBasis: 'structured',
  },
  {
    label: 'J&L Game Asian Import Switch release',
    input: {
      store: 'J&L Game',
      title: 'Chrono Cross: The Radical Dreamers Edition - Switch',
      productType: 'Video Games',
      tags: ['NEW', 'Asian Import'],
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedRegion: 'Asia',
    expectedRegionBasis: 'structured',
  },
  {
    label: 'J&L Game Pre-Owned with Used manufacturer placeholder nulled',
    input: {
      store: 'J&L Game',
      title: 'Octopath Traveler II - PlayStation 5',
      productType: 'Video Games',
      tags: ['Pre-Owned', 'USA'],
      manufacturer: 'Unknown',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedCondition: 'used',
    expectedManufacturer: null,
    expectedPublisher: null,
  },
  {
    label: 'J&L Game Action & Toy Figures productType rejected',
    input: {
      store: 'J&L Game',
      title: 'Samus Aran Figma Figure',
      productType: 'Action & Toy Figures',
      tags: ['NEW'],
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'J&L Game Plushies productType rejected',
    input: {
      store: 'J&L Game',
      title: 'Kirby Sleeping Plush',
      productType: 'Plushies',
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'J&L Game Books productType rejected',
    input: {
      store: 'J&L Game',
      title: 'Hyrule Historia Artbook',
      productType: 'Books',
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'J&L Game T-Shirts productType rejected',
    input: {
      store: 'J&L Game',
      title: 'Street Fighter Logo Tee',
      productType: 'T-Shirts',
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'J&L Game Music Vinyl productType rejected',
    input: {
      store: 'J&L Game',
      title: 'Castlevania Symphony of the Night 2XLP Vinyl',
      productType: 'Vinyl',
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
];

const GOLDEN_CORPUS_FULL: GoldenCorpusCase[] = [
  ...GOLDEN_CORPUS,
  {
    label:
      'J&L Game Video Games type hiding eShop Gift Card rejected by title safety regex',
    input: {
      store: 'J&L Game',
      title: 'Nintendo eShop Card $50',
      productType: 'Video Games',
      tags: ['NEW'],
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'regex_fallback',
  },
  {
    label: 'J&L Game empty product_type with eShop Card hits regex_fallback',
    input: {
      store: 'J&L Game',
      title: 'Nintendo eShop Card $50',
      productType: '',
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'regex_fallback',
  },
  {
    label: 'J&L Game Video Games with Code in a Box voucher rejected',
    input: {
      store: 'J&L Game',
      title: 'EA Sports FC 26 - Code in a Box - Switch',
      productType: 'Video Games',
      tags: ['NEW', 'European Import'],
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'regex_fallback',
  },
  {
    label: 'J&L Game Video Games with Soundtrack Only rejected',
    input: {
      store: 'J&L Game',
      title: 'Ys X Nordics - Soundtrack CD Only',
      productType: 'Video Games',
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'regex_fallback',
  },
  {
    label: 'J&L Game Video Games with Strategy Guide rejected',
    input: {
      store: 'J&L Game',
      title: 'Elden Ring Official Strategy Guide',
      productType: 'Video Games',
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'regex_fallback',
  },
  {
    label: 'J&L Game unrecognized productType Toys without game tag rejected',
    input: {
      store: 'J&L Game',
      title: 'Super Mario Odyssey Hat Prop',
      productType: 'Toys',
      tags: ['Mario'],
    },
    expectedKind: 'accessory',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'J&L Game Greatest Hits structured tag marked budget reprint',
    input: {
      store: 'J&L Game',
      title: 'God of War (PS4)',
      productType: 'Video Games',
      tags: ['NEW', 'Greatest Hits'],
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedBudgetReprint: true,
    expectedBudgetBasis: 'structured',
  },
  {
    label: 'J&L Game Keychains productType rejected',
    input: {
      store: 'J&L Game',
      title: 'Persona 5 Jack Frost Keychain',
      productType: 'Keychains',
    },
    expectedKind: 'accessory',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label:
      'J&L Game PlayStation Hits PS4 game preserves game status + budget flag',
    input: {
      store: 'J&L Game',
      title: 'Ratchet & Clank - PlayStation Hits (PS4)',
      productType: 'Video Games',
      tags: ['NEW'],
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedBudgetReprint: true,
    expectedBudgetBasis: 'regex_fallback',
  },

  // =========================================================================
  // 4. PNP Games (WooCommerce categories + attributes + Manufacturer extraction)
  // =========================================================================
  {
    label: 'PNP Games standard new Switch game with clean Manufacturer',
    input: {
      store: 'PNP Games',
      title: 'Shin Megami Tensei V: Vengeance (Switch)',
      categories: ['SWITCH - NEW - GAMES'],
      attributes: {
        'Product Type': 'Game',
        Condition: 'New',
        Manufacturer: 'Atlus',
      },
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedCondition: 'new',
    expectedManufacturer: 'Atlus',
    expectedPublisher: 'Atlus',
  },
  {
    label: 'PNP Games Manufacturer strips (EU Import) and infers Europe region',
    input: {
      store: 'PNP Games',
      title: 'Like a Dragon: Infinite Wealth (PS5)',
      categories: ['PS5 - NEW - GAMES'],
      attributes: {
        'Product Type': 'Game',
        Condition: 'New',
        Manufacturer: 'Sega (EU Import)',
      },
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedRegion: 'Europe',
    expectedRegionBasis: 'structured',
    expectedManufacturer: 'Sega',
    expectedPublisher: 'Sega',
  },
  {
    label: 'PNP Games Manufacturer Not Specified yields null publisher',
    input: {
      store: 'PNP Games',
      title: 'Bayonetta 2 (Switch)',
      categories: ['SWITCH - USED - GAMES - COMPLETE'],
      attributes: {
        'Product Type': 'Game',
        Condition: 'Used',
        Manufacturer: 'Not Specified',
      },
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedCondition: 'used',
    expectedManufacturer: null,
    expectedPublisher: null,
  },
  {
    label:
      'PNP Games Manufacturer equal to shop name PNP Games yields null publisher',
    input: {
      store: 'PNP Games',
      title: 'Unicorn Overlord (PS5)',
      categories: ['PS5 - NEW - GAMES'],
      attributes: {
        'Product Type': 'Game',
        Manufacturer: 'PNP Games',
      },
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedManufacturer: null,
    expectedPublisher: null,
  },
  {
    label: 'PNP Games USED - GAMES - COMPLETE is physical game',
    input: {
      store: 'PNP Games',
      title: 'Astro Bot (PS5)',
      categories: ['PS5 - USED - GAMES - COMPLETE'],
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedCondition: 'used',
    expectedPublisher: null,
  },
  {
    label: 'PNP Games USED - GAMES - DISC ONLY rejected as incomplete_loose',
    input: {
      store: 'PNP Games',
      title: 'Resident Evil 4 (PS4)',
      categories: ['PS4 - USED - GAMES - DISC ONLY'],
      attributes: { 'Product Type': 'Game', Condition: 'Used' },
    },
    expectedKind: 'incomplete_loose',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
    expectedCondition: 'used',
  },
  {
    label: 'PNP Games USED - GAMES - CART ONLY rejected as incomplete_loose',
    input: {
      store: 'PNP Games',
      title: 'Pokemon HeartGold (DS)',
      categories: ['DS - USED - GAMES - CART ONLY'],
      attributes: { Condition: 'Used' },
    },
    expectedKind: 'incomplete_loose',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'PNP Games USED - GAMES - CASE ONLY rejected as incomplete_loose',
    input: {
      store: 'PNP Games',
      title: 'Chrono Trigger (DS)',
      categories: ['DS - USED - GAMES - CASE ONLY'],
    },
    expectedKind: 'incomplete_loose',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'PNP Games USED - GAMES - MANUAL ONLY rejected as incomplete_loose',
    input: {
      store: 'PNP Games',
      title: 'EarthBound Manual',
      categories: ['SNES - MANUAL ONLY'],
    },
    expectedKind: 'incomplete_loose',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'PNP Games STORE SUPPLIES rejected as supplies',
    input: {
      store: 'PNP Games',
      title: 'Universal Game Protective Sleeve Pack (50)',
      categories: ['STORE SUPPLIES'],
    },
    expectedKind: 'supplies',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'PNP Games BATTERIES/REPAIR PARTS rejected as supplies',
    input: {
      store: 'PNP Games',
      title: 'CR2025 Tabbed Save Battery',
      categories: ['BATTERIES/REPAIR PARTS'],
    },
    expectedKind: 'supplies',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'PNP Games ALL NEW ACCESSORIES rejected as accessory',
    input: {
      store: 'PNP Games',
      title: 'Hori Fighting Stick Alpha (PS5)',
      categories: ['ALL NEW ACCESSORIES'],
    },
    expectedKind: 'accessory',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'PNP Games PS5 CONSOLES category rejected as hardware',
    input: {
      store: 'PNP Games',
      title: 'PlayStation 5 Pro Console',
      categories: ['PS5 - CONSOLES'],
    },
    expectedKind: 'hardware',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'PNP Games attr Product Type Controller rejected',
    input: {
      store: 'PNP Games',
      title: 'Sony DualSense Edge Controller',
      categories: ['PS5'],
      attributes: { 'Product Type': 'Controller' },
    },
    expectedKind: 'accessory',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'PNP Games attr Product Type Console rejected',
    input: {
      store: 'PNP Games',
      title: 'Nintendo Switch 2 Mario Kart Bundle Console',
      categories: ['SWITCH 2'],
      attributes: { 'Product Type': 'Console' },
    },
    expectedKind: 'hardware',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'PNP Games attr Product Type Vinyl rejected',
    input: {
      store: 'PNP Games',
      title: 'Celeste Complete Vinyl Box',
      categories: ['MERCH'],
      attributes: { 'Product Type': 'Vinyl' },
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'PNP Games HTML entities decoded in Manufacturer attribute',
    input: {
      store: 'PNP Games',
      title: 'Disgaea 7: Vows of the Virtueless',
      categories: ['PS5 - NEW - GAMES'],
      attributes: {
        'Product Type': 'Game',
        Manufacturer: 'NIS America &amp; Spike Chunsoft (US Import)',
      },
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedManufacturer: 'NIS America & Spike Chunsoft',
    expectedPublisher: 'NIS America & Spike Chunsoft',
  },
  {
    label: 'PNP Games ALL NEW SOFTWARE category accepted',
    input: {
      store: 'PNP Games',
      title: 'Triangle Strategy (Switch)',
      categories: ['ALL NEW SOFTWARE', 'SWITCH - NEW - GAMES'],
      attributes: { Manufacturer: 'Square Enix' },
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedPublisher: 'Square Enix',
  },
  {
    label: 'PNP Games categoryHint toy rejects standalone amiibo',
    input: {
      store: 'PNP Games',
      title: 'Mario - Super Smash Bros. Series',
      platform: 'amiibo',
      categoryHint: 'toy',
    },
    expectedKind: 'toy',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'PNP Games game+amiibo Starter Pack is physical game',
    input: {
      store: 'PNP Games',
      title: 'Chibi-Robo! Zip Lash - amiibo Bundle (3DS)',
      categories: ['3DS - NEW - GAMES'],
      attributes: { 'Product Type': 'Game' },
      categoryHint: 'toy',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
  },
  {
    label: 'PNP Games Nintendo Selects via WooCommerce category',
    input: {
      store: 'PNP Games',
      title: 'Donkey Kong Country: Tropical Freeze (Wii U)',
      categories: ['WII U - NEW - GAMES', 'Nintendo Selects'],
      attributes: { 'Product Type': 'Game', Manufacturer: 'Nintendo' },
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedBudgetReprint: true,
    expectedBudgetBasis: 'structured',
    expectedPublisher: 'Nintendo',
  },
  {
    label:
      'PNP Games Japanese Import Manufacturer annotation sets Japan region',
    input: {
      store: 'PNP Games',
      title: 'Mother 3 Deluxe Box',
      categories: ['GBA - USED - GAMES - COMPLETE'],
      attributes: {
        'Product Type': 'Game',
        Manufacturer: 'Nintendo (Japanese Import)',
      },
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedRegion: 'Japan',
    expectedRegionBasis: 'structured',
    expectedManufacturer: 'Nintendo',
    expectedPublisher: 'Nintendo',
  },
  {
    label:
      'PNP Games Xbox Series X new game with Capricorn/Bandai manufacturer',
    input: {
      store: 'PNP Games',
      title: 'Tekken 8 (Xbox Series X)',
      categories: ['XBOX SERIES X - NEW - GAMES'],
      attributes: {
        'Product Type': 'Game',
        Condition: 'New',
        Manufacturer: 'Bandai Namco',
      },
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedCondition: 'new',
    expectedPublisher: 'Bandai Namco',
  },
  {
    label: 'PNP Games PSP UMD Movie / Unknown manufacturer handles cleanly',
    input: {
      store: 'PNP Games',
      title: 'Crisis Core: Final Fantasy VII (PSP)',
      categories: ['PSP - USED - GAMES - COMPLETE'],
      attributes: {
        'Product Type': 'Game',
        Condition: 'Used',
        Manufacturer: 'TBD',
      },
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedCondition: 'used',
    expectedManufacturer: null,
    expectedPublisher: null,
  },
  {
    label: 'PNP Games Trading Card Games attr rejected',
    input: {
      store: 'PNP Games',
      title: 'Pokemon Scarlet & Violet Booster Pack',
      attributes: { 'Product Type': 'Trading Card Games' },
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },

  // =========================================================================
  // 5. Boutique Physical Publishers & Aggregators (13 publishers + CastleMania + LGN)
  // =========================================================================
  {
    label:
      'Limited Run Games Switch physical release preserves boutique publisher',
    input: {
      store: 'Limited Run Games',
      title: 'Switch Limited Run #224: Pentiment',
      productType: 'Games',
      tags: ['Nintendo Switch'],
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedPublisher: 'Limited Run Games',
  },
  {
    label: 'Limited Run Games Vinyl LP rejected',
    input: {
      store: 'Limited Run Games',
      title: 'Pentiment Official 2xLP Vinyl Soundtrack',
      productType: 'Vinyl',
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'Limited Run Games Books product_type rejected',
    input: {
      store: 'Limited Run Games',
      title: 'Castlevania Anniversary Retrospective Book',
      productType: 'Books',
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'Limited Run Games Shirts product_type rejected',
    input: {
      store: 'Limited Run Games',
      title: 'Gex Logo T-Shirt - Large',
      productType: 'Shirts',
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'Limited Run Games multi-box Series Collector Mega Pack rejected',
    input: {
      store: 'Limited Run Games',
      title: 'Limited Run Series 12 Collector Mega Pack',
      productType: 'Games',
    },
    expectedKind: 'multi_box_bundle',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'regex_fallback',
  },
  {
    label: 'Limited Run Games standalone Merch Collector Bundle rejected',
    input: {
      store: 'Limited Run Games',
      title: 'Shantae Merch Collector Bundle',
      productType: 'Games',
    },
    expectedKind: 'multi_box_bundle',
    expectedPhysicalGame: false,
  },
  {
    label: 'Limited Run Games Trading Cards tag rejected on non-edition tag',
    input: {
      store: 'Limited Run Games',
      title: 'LRG Trading Card Booster Box',
      productType: 'Merchandise',
      tags: ['Trading Cards'],
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'Super Rare Games SRG release preserves Super Rare Games publisher',
    input: {
      store: 'Super Rare Games',
      title: 'SRG#110: Cassette Beasts (Switch)',
      productType: 'Nintendo Switch Games',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedPublisher: 'Super Rare Games',
  },
  {
    label: 'Super Rare Games Enamel Pin rejected',
    input: {
      store: 'Super Rare Games',
      title: 'SRG Logo Enamel Pin',
      productType: 'Lapel Pins',
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'iam8bit PS5 physical game preserves iam8bit publisher',
    input: {
      store: 'iam8bit',
      title: 'Cocoon (PS5 Exclusive Edition)',
      productType: 'Video Games',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedPublisher: 'iam8bit',
  },
  {
    label: 'iam8bit Audio Cassette rejected',
    input: {
      store: 'iam8bit',
      title: 'Stray Cassette Soundtrack',
      productType: 'Cassettes',
    },
    expectedKind: 'accessory',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'Fangamer Switch physical release preserves Fangamer publisher',
    input: {
      store: 'Fangamer',
      title: 'Hollow Knight Standard Edition (Nintendo Switch)',
      productType: 'Games',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedPublisher: 'Fangamer',
  },
  {
    label: 'Fangamer Plushie rejected',
    input: {
      store: 'Fangamer',
      title: 'Grub Talking Plush',
      productType: 'Plushies',
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label: 'Strictly Limited Games preserves publisher',
    input: {
      store: 'Strictly Limited Games',
      title: 'Eschatos - Nintendo Switch (Collector Edition)',
      productType: 'Physical Edition',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedPublisher: 'Strictly Limited Games',
  },
  {
    label: 'NIS America preserves publisher',
    input: {
      store: 'NIS America',
      title: 'The Legend of Heroes: Trails through Daybreak II (PS5)',
      productType: 'PS5 Games',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedPublisher: 'NIS America',
  },
  {
    label: 'Aksys Games preserves publisher',
    input: {
      store: 'Aksys Games',
      title: 'Under Night In-Birth II Sys:Celes (Switch)',
      productType: 'Switch Games',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedPublisher: 'Aksys Games',
  },
  {
    label: 'Clear River Games preserves publisher',
    input: {
      store: 'Clear River Games',
      title: 'Yars Rising (PS5)',
      productType: 'Video Games',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedPublisher: 'Clear River Games',
  },
  {
    label: 'Serenity Forge preserves publisher',
    input: {
      store: 'Serenity Forge',
      title: 'Slay the Princess - The Pristine Cut (PS5)',
      productType: 'Games',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedPublisher: 'Serenity Forge',
  },
  {
    label: 'Premium Edition Games preserves publisher',
    input: {
      store: 'Premium Edition Games',
      title: 'Pigeon Dev Games Collection #01 (Switch)',
      productType: 'Games',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedPublisher: 'Premium Edition Games',
  },
  {
    label: 'Silver Lining Direct preserves publisher',
    input: {
      store: 'Silver Lining Direct',
      title: 'The Spirit of the Samurai (PS5)',
      productType: 'PS5 Games',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedPublisher: 'Silver Lining Direct',
  },
  {
    label: 'First Press Games preserves publisher',
    input: {
      store: 'First Press Games',
      title: 'Chained Echoes (PS4 Regular Edition)',
      productType: 'Video Games',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedPublisher: 'First Press Games',
  },
  {
    label: 'Nicalis preserves publisher',
    input: {
      store: 'Nicalis',
      title: 'Cave Story+ (Nintendo Switch)',
      productType: 'Nintendo Switch',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedPublisher: 'Nicalis',
  },
  {
    label: 'CastleMania treated as retail reseller -> publisher null',
    input: {
      store: 'CastleMania',
      title: 'HD Retrovision SNES Component Cable',
      productType: 'Cables',
    },
    expectedKind: 'accessory',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
    expectedPublisher: null,
  },
  {
    label:
      'CastleMania physical game release keeps publisher null without manufacturer',
    input: {
      store: 'CastleMania',
      title: 'Paprium (Genesis Cartridge)',
      productType: 'Games',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedPublisher: null,
  },
  {
    label:
      'Limited Game News aggregator sets publisher null without manufacturer',
    input: {
      store: 'Limited Game News',
      title: 'Fuga: Melodies of Steel 1 + 2 Collection | Switch',
      productType: 'Video Games',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedPublisher: null,
  },

  // =========================================================================
  // 6. Edge-case Fallback, Bundle-with-Game, and Regression Title Matrix
  // =========================================================================
  {
    label: 'Complete in Box with Game and Poster allowed',
    input: {
      store: 'VGP',
      title: 'Persona 5 Royal - Complete in Box with Game and Poster (PS5)',
      productType: 'PS5',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
  },
  {
    label: 'Collector Edition with Plushie allowed (not standalone plush)',
    input: {
      store: 'Limited Run Games',
      title: 'Klonoa Plushie Bundle Edition (Switch)',
      productType: 'Games',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
  },
  {
    label: 'Turntable / Slipmat merch rejected',
    input: {
      store: 'iam8bit',
      title: 'Persona 5 Turntable Slipmat Set',
      productType: '',
    },
    expectedKind: 'accessory',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'regex_fallback',
  },
  {
    label: 'PlayStation VR HD Camera rejected',
    input: {
      store: 'Game Over Videogames',
      title: 'PlayStation HD Camera for PS5',
      productType: '',
    },
    expectedKind: 'accessory',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'regex_fallback',
  },
  {
    label: 'Empty Steelbook Case Only rejected',
    input: {
      store: 'VGP',
      title: 'Final Fantasy VII Rebirth Empty Steelbook',
      productType: 'PS5',
    },
    expectedKind: 'incomplete_loose',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'regex_fallback',
  },
  {
    label: 'Game Not Included explicitly rejected',
    input: {
      store: 'Limited Run Games',
      title: 'Scott Pilgrim Classic Case (Game Not Included)',
      productType: 'Games',
    },
    expectedKind: 'incomplete_loose',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'regex_fallback',
  },
  {
    label: 'Fallback European PAL Import in title without tags',
    input: {
      store: 'VGP',
      title: 'Dead Cells: Return to Castlevania [PAL Import] (Switch)',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedRegion: 'Europe',
    expectedRegionBasis: 'regex_fallback',
  },
  {
    label: 'Fallback Japan JPN Import in title without tags',
    input: {
      store: 'VGP',
      title: 'Okami HD (JPN Import) - PS4',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedRegion: 'Japan',
    expectedRegionBasis: 'regex_fallback',
  },
  {
    label: 'Fallback Asian English in title without tags',
    input: {
      store: 'VGP',
      title: 'SD Gundam G Generation Cross Rays (Asia English) - Switch',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedRegion: 'Asia',
    expectedRegionBasis: 'regex_fallback',
  },
  {
    label: 'Multi-word non-edition Bundle with Volume 1 & Volume 2 rejected',
    input: {
      store: 'Strictly Limited Games',
      title: 'Turrican Anthology Volume 1 & Volume 2 Collection Bundle',
      productType: 'Games',
    },
    expectedKind: 'multi_box_bundle',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'regex_fallback',
  },
  {
    label:
      'Volume Bundle Edition allowed (negative lookahead excludes Bundle Edition)',
    input: {
      store: 'VGP',
      title: 'Tomb Raider I-III Remastered Bundle Edition (PS5)',
      productType: 'PS5',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
  },
  {
    label: 'Trailing PS Platinum reprint detected on PS2 (platformId=30)',
    input: {
      store: 'Game Over Videogames',
      title: 'Gran Turismo 4 - Platinum',
      platformId: 30,
      productType: '-PS2:USED',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedBudgetReprint: true,
    expectedBudgetBasis: 'regex_fallback',
  },
  {
    label: 'Skylanders Sensei standalone figure rejected',
    input: {
      store: 'Game Over Videogames',
      title: 'Skylanders Sensei King Pen Figure',
      productType: 'Wii U',
    },
    expectedKind: 'toy',
    expectedPhysicalGame: false,
  },
  {
    label:
      'Xbox Live Arcade game not wrongly flagged by Xbox Live gift card rule',
    input: {
      store: 'Game Over Videogames',
      title: 'Xbox Live Arcade Compilation Disc',
      productType: '-X360:USED',
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
  },
  {
    label: 'Pre-Order Megapack on Boutique storefront rejected',
    input: {
      store: 'Limited Run Games',
      title: 'July Pre-Order Mega Pack (Switch)',
      productType: 'Games',
    },
    expectedKind: 'multi_box_bundle',
    expectedPhysicalGame: false,
  },
  {
    label: 'Standee & Acrylic Stand rejected',
    input: {
      store: 'Fangamer',
      title: 'Deltarune Ralsei Acrylic Stand',
      productType: 'Merchandise',
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
  {
    label:
      'PNP Games Switch Pre-Owned Complete preserves game status and condition',
    input: {
      store: 'PNP Games',
      title: 'Astral Chain (Switch)',
      categories: ['SWITCH - USED - GAMES - COMPLETE'],
      attributes: {
        'Product Type': 'Game',
        Condition: 'Used',
        Manufacturer: 'Nintendo',
      },
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedCondition: 'used',
    expectedPublisher: 'Nintendo',
  },
  {
    label:
      'VGP Collector Edition tag does not false-trigger non-game tag check',
    input: {
      store: 'VGP',
      title: 'Yooka-Laylee and the Impossible Lair',
      productType: 'Switch',
      tags: ["Collector's Edition", 'Platformer'],
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
  },
  {
    label: 'Limited Run Collector Edition + Vinyl Edition tag safe',
    input: {
      store: 'Limited Run Games',
      title: 'Sea of Stars - Collector Edition',
      productType: 'Games',
      tags: ['Physical Edition', 'Vinyl Edition'],
    },
    expectedKind: 'game',
    expectedPhysicalGame: true,
    expectedDecisionBasis: 'structured',
    expectedPublisher: 'Limited Run Games',
  },
  {
    label: 'Standalone Comic Coloring Book rejected',
    input: {
      store: 'Fangamer',
      title: 'Undertale Coloring Book (Softcover)',
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
  },
  {
    label: 'Nendoroid Doll rejected',
    input: {
      store: 'Limited Run Games',
      title: 'Samus Nendoroid Figure',
    },
    expectedKind: 'merch',
    expectedPhysicalGame: false,
  },
  {
    label: 'PNP Games DS Cartridge Only attribute / category rejected',
    input: {
      store: 'PNP Games',
      title: 'Castlevania: Order of Ecclesia',
      categories: ['DS - USED - CARTRIDGE ONLY'],
      attributes: { Condition: 'Used' },
    },
    expectedKind: 'incomplete_loose',
    expectedPhysicalGame: false,
    expectedDecisionBasis: 'structured',
  },
];

describe('storefront_classifier', () => {
  it('maintains a >= 120-item golden corpus across all storefront types', () => {
    expect(GOLDEN_CORPUS_FULL.length).toBeGreaterThanOrEqual(120);
  });

  it.each(GOLDEN_CORPUS_FULL)('$label', (tc) => {
    const actual = classifyStorefrontProduct(tc.input);
    expect(actual.kind).toBe(tc.expectedKind);
    expect(actual.isPhysicalGame).toBe(tc.expectedPhysicalGame);
    if (tc.expectedDecisionBasis !== undefined) {
      expect(actual.decisionBasis).toBe(tc.expectedDecisionBasis);
    }
    if (tc.expectedBudgetReprint !== undefined) {
      expect(actual.isBudgetReprint).toBe(tc.expectedBudgetReprint);
    }
    if (tc.expectedBudgetBasis !== undefined) {
      expect(actual.budgetBasis).toBe(tc.expectedBudgetBasis);
    }
    if (tc.expectedRegion !== undefined) {
      expect(actual.region).toBe(tc.expectedRegion);
    }
    if (tc.expectedRegionBasis !== undefined) {
      expect(actual.regionBasis).toBe(tc.expectedRegionBasis);
    }
    if (tc.expectedCondition !== undefined) {
      expect(actual.condition).toBe(tc.expectedCondition);
    }
    if (tc.expectedPublisher !== undefined) {
      expect(actual.publisher).toBe(tc.expectedPublisher);
    }
    if (tc.expectedManufacturer !== undefined) {
      expect(actual.manufacturer).toBe(tc.expectedManufacturer);
    }
  });

  describe('normalizeStoreManufacturer & resolveStorefrontPublisher', () => {
    it('cleans import parentheticals and HTML entities while rejecting placeholders & shops', () => {
      expect(normalizeStoreManufacturer('Sega (EU Import)')).toBe('Sega');
      expect(normalizeStoreManufacturer('Capcom (Japanese Import)')).toBe(
        'Capcom',
      );
      expect(
        normalizeStoreManufacturer('Spike Chunsoft &amp; MAGES. (US Import)'),
      ).toBe('Spike Chunsoft & MAGES.');
      expect(normalizeStoreManufacturer('Not Specified')).toBeNull();
      expect(normalizeStoreManufacturer('N/A')).toBeNull();
      expect(normalizeStoreManufacturer('Unknown')).toBeNull();
      expect(normalizeStoreManufacturer('VGP')).toBeNull();
      expect(normalizeStoreManufacturer('VideoGamesPlus')).toBeNull();
      expect(normalizeStoreManufacturer('PNP Games')).toBeNull();
      expect(normalizeStoreManufacturer('Limited Game News')).toBeNull();
    });

    it('uses cleaned manufacturer over boutique store name, otherwise allows boutique publishers only', () => {
      expect(
        resolveStorefrontPublisher({
          store: 'PNP Games',
          manufacturer: 'Square Enix (EU Import)',
        }),
      ).toBe('Square Enix');
      expect(
        resolveStorefrontPublisher({ store: 'VGP', manufacturer: null }),
      ).toBeNull();
      expect(
        resolveStorefrontPublisher({
          store: 'Game Over Videogames',
          manufacturer: 'Generic',
        }),
      ).toBeNull();
      expect(
        resolveStorefrontPublisher({
          store: 'Limited Game News',
          manufacturer: 'Unspecified',
        }),
      ).toBeNull();
      expect(
        resolveStorefrontPublisher({
          store: 'CastleMania',
          manufacturer: undefined,
        }),
      ).toBeNull();
      expect(
        resolveStorefrontPublisher({
          store: 'Limited Run Games',
          manufacturer: null,
        }),
      ).toBe('Limited Run Games');
      expect(
        resolveStorefrontPublisher({
          store: 'First Press Games',
          manufacturer: undefined,
        }),
      ).toBe('First Press Games');
    });
  });

  describe('stripAmbiguousChoiceEdition', () => {
    it('strips ambiguous Standard or/and edition choice labels while preserving genuine single editions', () => {
      expect(
        stripAmbiguousChoiceEdition(
          'Far Cry 6 (Standard or Yara Edition) (PS4)',
        ),
      ).toEqual({ title: 'Far Cry 6 (PS4)', hadAmbiguousChoice: true });

      expect(
        stripAmbiguousChoiceEdition(
          'Metaphor: ReFantazio - Standard or Launch Edition',
        ),
      ).toEqual({
        title: 'Metaphor: ReFantazio',
        hadAmbiguousChoice: true,
      });

      expect(
        stripAmbiguousChoiceEdition(
          'Persona 3 Reload - Standard and Deluxe Edition',
        ),
      ).toEqual({ title: 'Persona 3 Reload', hadAmbiguousChoice: true });

      expect(
        stripAmbiguousChoiceEdition(
          'Elden Ring - Shadow of the Erdtree Edition (PS5)',
        ),
      ).toEqual({
        title: 'Elden Ring - Shadow of the Erdtree Edition (PS5)',
        hadAmbiguousChoice: false,
      });
    });
  });

  describe('isCanonicalNoiseTitle & false-positive regression guards', () => {
    it('preserves Pokemon Platinum, Wolfenstein New Order, There Is No Game, Hell Let Loose, and curated PSVR Demo Discs', () => {
      expect(isCanonicalNoiseTitle('Pokémon Platinum Version', 21)).toBe(false);
      expect(isCanonicalNoiseTitle('Wolfenstein: The New Order', 26)).toBe(
        false,
      );
      expect(
        isStorefrontNonGameOrMultiBoxBundle(
          'There Is No Game: Wrong Dimension',
        ),
      ).toBe(false);
      expect(
        isStorefrontNonGameOrMultiBoxBundle('Hell Let Loose: Vietnam'),
      ).toBe(false);
      expect(
        isStorefrontNonGameOrMultiBoxBundle('Hell Let Loose Deluxe Edition'),
      ).toBe(false);
      expect(
        isStorefrontNonGameOrMultiBoxBundle(
          'Beyond Two Souls - Loose Disc from Two Game Set',
        ),
      ).toBe(true);
      expect(
        isStorefrontNonGameOrMultiBoxBundle('Super Mario 64 (Loose)'),
      ).toBe(true);
      expect(isCanonicalNoiseTitle('PlayStation VR Demo Disc', 34)).toBe(false);
      expect(isCanonicalNoiseTitle('PlayStation VR Demo Disc 2', 34)).toBe(
        false,
      );
      expect(isCanonicalNoiseTitle('PlayStation VR Demo Disc 3', 34)).toBe(
        false,
      );
    });

    it('rejects budget reprints, demos, kiosks, NFR, and code-in-a-box titles', () => {
      expect(isCanonicalNoiseTitle('Bloodborne (PlayStation Hits)', 34)).toBe(
        true,
      );
      expect(
        isCanonicalNoiseTitle('Mario Kart 8 Deluxe', 26, 'Nintendo Selects'),
      ).toBe(true);
      expect(isCanonicalNoiseTitle('God of War - Platinum', 30)).toBe(true);
      expect(
        isCanonicalNoiseTitle('Super Mario Odyssey [Not For Resale]', 26),
      ).toBe(true);
      expect(isCanonicalNoiseTitle('Just Dance 2025 - Code in a Box', 26)).toBe(
        true,
      );
      expect(isCanonicalNoiseTitle('Kiosk Demo Disc Vol. 4', 32)).toBe(true);
    });

    it('delegates positive product type, bundle gate, toy helper, and HTML entity decoding cleanly', () => {
      expect(isPositiveGameProductType('Video Games')).toBe(true);
      expect(isPositiveGameProductType('Switch 2')).toBe(true);
      expect(isPositiveGameProductType('Accessories')).toBe(false);
      expect(isPositiveGameProductType('Shirts', 'Cotton')).toBe(false);

      expect(
        isStorefrontNonGameOrMultiBoxBundle('Metroid Dread', '-NSW:NEW', ''),
      ).toBe(false);
      expect(
        isStorefrontNonGameOrMultiBoxBundle(
          'Pro Controller',
          'Switch',
          'Controller',
        ),
      ).toBe(true);
      expect(
        isStandaloneToyListingFromInput({
          store: 'PNP Games',
          title: 'Link Tears of the Kingdom',
          platform: 'amiibo',
          categoryHint: 'toy',
        }),
      ).toBe(true);
      expect(
        decodeHtmlEntities(
          'Atelier Yumia &amp; Dragon&#8217;s Dogma &#8211; 2&times; Edition',
        ),
      ).toBe("Atelier Yumia & Dragon's Dogma - 2× Edition");
      expect(
        normalizeTitleForMatching("Koumajou Remilia Ⅱ: Stranger's Requiem"),
      ).toBe(
        normalizeTitleForMatching("Koumajou Remilia II: Stranger's Requiem"),
      );
      expect(normalizeTitleForMatching('Ys Ⅷ: Lacrimosa of DANA')).toBe(
        normalizeTitleForMatching('Ys VIII: Lacrimosa of DANA'),
      );
    });

    it('enforces pre-structured hardware, PC-key, and code-only invariants while protecting ambiguous genre tags', () => {
      // False-positive tag protections (real physical games)
      expect(
        classifyStorefrontProduct({
          store: 'VGP',
          title: 'Code Name STEAM - Strike Team Eliminating the Alien Menace',
          productType: '3DS',
          tags: ['3DS', 'STEAM', 'Strategy'],
        }).isPhysicalGame,
      ).toBe(true);
      expect(
        classifyStorefrontProduct({
          store: 'Limited Run Games',
          title: 'Backbeat',
          productType: 'Switch',
          tags: ['Board Game', 'Games'],
        }).isPhysicalGame,
      ).toBe(true);
      expect(
        classifyStorefrontProduct({
          store: 'iam8bit',
          title: 'Manifold Garden',
          productType: 'Playstation',
          tags: ['Accessories', 'Physical'],
        }).isPhysicalGame,
      ).toBe(true);
      expect(
        classifyStorefrontProduct({
          store: 'PNP Games',
          title: 'Bloodrayne 1 + 2 Revamped Dual Pack With Slipcover',
          attributes: { 'Product Type': 'Game' },
        }).isPhysicalGame,
      ).toBe(true);
      expect(
        classifyStorefrontProduct({
          store: 'PNP Games',
          title: 'Blacksmith of the Sand Kingdom Ost Bundle',
          attributes: { 'Product Type': 'Game' },
        }).isPhysicalGame,
      ).toBe(true);
      expect(
        classifyStorefrontProduct({
          store: 'PNP Games',
          title: 'Stage Tour Game and Kramer Wireless Controller Bundle',
          attributes: { 'Product Type': 'Game' },
        }).isPhysicalGame,
      ).toBe(true);

      // True non-games disguised by structured game labels
      expect(
        classifyStorefrontProduct({
          store: 'Strictly Limited Games',
          title: 'Simon the Sorcerer Origins Special Edition (PC - Steam Key)',
          productType: "Playstation 5 Collector's Edition",
          tags: ['PC Game', 'Steam', 'Adventure'],
        }).isPhysicalGame,
      ).toBe(false);
      expect(
        classifyStorefrontProduct({
          store: 'J&L Game',
          title:
            'SONY PlayStation 5 Console Slim Disc Edition 1 TB (Ghost of Yotei) (Model CFI-2015)',
          productType: 'Video Games',
          tags: ['Consoles', 'PlayStation 5', 'Video Games'],
        }).isPhysicalGame,
      ).toBe(false);
      expect(
        classifyStorefrontProduct({
          store: 'Game Over Videogames',
          title:
            'PS5 Horizon Forbidden West - Regalla Edition - COMPLETE BIG BOX - GAME IS DOWNLOAD CODE ONLY',
          productType: '-PS5:USED',
        }).isPhysicalGame,
      ).toBe(false);
      expect(
        classifyStorefrontProduct({
          store: 'Game Over Videogames',
          title:
            'PS5 Storage Expansion - Internal Solid State Drive SSD - 1 TB - WD_BLACK SN850 NVMe',
          productType: '-PS5:USED',
        }).isPhysicalGame,
      ).toBe(false);
      expect(
        classifyStorefrontProduct({
          store: 'Game Over Videogames',
          title:
            'PS4 Call of Duty - Modern Warfare - Dark Edition - NIGHT VISION GOGGLES ONLY',
          productType: '-PS4:USED',
        }).isPhysicalGame,
      ).toBe(false);
      expect(
        classifyStorefrontProduct({
          store: 'Game Over Videogames',
          title:
            'PS4 PS3 Controller (3rd) - Wired - Arcade Fight Stick - HORI - USED',
          productType: '-PS4:USED',
        }).isPhysicalGame,
      ).toBe(false);
      expect(
        classifyStorefrontProduct({
          store: 'VGP',
          title: 'DATEL ACTION REPLAY POWER SAVES - 3DS',
          productType: 'Nintendo 3DS',
          tags: ['3DS', '3DS Games'],
        }).isPhysicalGame,
      ).toBe(false);
      expect(
        classifyStorefrontProduct({
          store: 'VGP',
          title:
            'CRKD Nitro Deck Rocket League Silver Edition - Nintendo Switch',
          productType: 'Nintendo Switch',
          tags: ['NINTENDO SWITCH GAMES', 'SWITCH'],
        }).isPhysicalGame,
      ).toBe(false);
      expect(
        classifyStorefrontProduct({
          store: 'Limited Run Games',
          title: 'Turok Commemorative Slipcase Xbox Triple Pack',
          productType: 'Games',
          tags: ['Merch', 'Slipcover'],
        }).isPhysicalGame,
      ).toBe(false);
    });

    it('normalizes compound import manufacturer labels and resolves compound import regions', () => {
      expect(normalizeStoreManufacturer('Capcom (JP or ASIA Import)')).toBe(
        'Capcom',
      );
      expect(normalizeStoreManufacturer('Namco Bandai EU Import')).toBe(
        'Namco Bandai',
      );
      expect(normalizeStoreManufacturer('Square Enix Japan or AS Import')).toBe(
        'Square Enix',
      );
      expect(normalizeStoreManufacturer('Sony (Indirect)')).toBe('Sony');
      expect(normalizeStoreManufacturer('THQ  Nordic')).toBe('THQ Nordic');

      const capcomJp = classifyStorefrontProduct({
        store: 'PNP Games',
        title: 'Phoenix Wright Ace Attorney Trilogy',
        attributes: {
          'Product Type': 'Game',
          Manufacturer: 'Capcom (JP or ASIA Import)',
        },
      });
      expect(capcomJp.publisher).toBe('Capcom');
      expect(capcomJp.region).toBe('Japan');
      expect(capcomJp.regionBasis).toBe('structured');

      const namcoEu = classifyStorefrontProduct({
        store: 'PNP Games',
        title: 'Tales of Arise',
        attributes: {
          'Product Type': 'Game',
          Manufacturer: 'Namco Bandai EU Import',
        },
      });
      expect(namcoEu.publisher).toBe('Namco Bandai');
      expect(namcoEu.region).toBe('Europe');

      const jlImportOverridingUsaTag = classifyStorefrontProduct({
        store: 'J&L Game',
        title:
          'Metal Gear Solid V: The Definitive Experience - (PS4) PlayStation 4 [Pre-Owned] (European Import)',
        productType: 'Video Games',
        tags: ['Konami', 'PlayStation 4', 'Pre-Owned', 'USA', 'Video Games'],
      });
      expect(jlImportOverridingUsaTag.region).toBe('Europe');
    });

    it('builds unified storefront canonical candidates while cleaning Game Over clerk blurbs', () => {
      const skullgirls = buildStorefrontCanonicalCandidate({
        store: 'Game Over Videogames',
        source: 'retail_catalog',
        platformId: 34,
        rawTitle:
          'PS4 Skullgirls 2nd Encore - Limited Run #97 - Game, Manual, and Slipcover - No Soundtrack',
        productType: '-PS4:USED',
      });
      expect(skullgirls?.raw_title).toBe('Skullgirls 2nd Encore');
      expect(skullgirls?.publisher).toBeNull();
      expect(skullgirls?.region).toBe('USA');

      const borderlands = buildStorefrontCanonicalCandidate({
        store: 'Game Over Videogames',
        source: 'retail_catalog',
        platformId: 49,
        rawTitle:
          'XB1 Borderlands 3 - Super Deluxe Edition - Game and Steelbook - DLC MAY NOT BE INCLUDED',
        productType: '-XB1:USED',
      });
      expect(borderlands?.raw_title).toBe(
        'Borderlands 3 - Super Deluxe Edition',
      );
      expect(borderlands?.variants).toBe('Super Deluxe Edition');

      const lgn = buildStorefrontCanonicalCandidate({
        store: 'Limited Game News',
        source: 'lgn',
        platformId: 26,
        rawTitle: 'Play-Asia: River City Girls Zero (Edition) | Switch',
        displayTitle: 'River City Girls Zero',
        edition: 'Collector Edition',
      });
      expect(lgn?.source).toBe('lgn');
      expect(lgn?.variants).toBeNull();
      expect(lgn?.publisher).toBeNull();
      expect(lgn?.region).toBe('Asia');

      const sign = buildStorefrontCanonicalCandidate({
        store: 'Game Over Videogames',
        source: 'retail_catalog',
        platformId: 34,
        rawTitle: 'Signalis - Complete with Lenticular Photo and Game',
        productType: '-PS4:USED',
      });
      expect(sign?.raw_title).toBe('Signalis');

      const lbp = buildStorefrontCanonicalCandidate({
        store: 'Game Over Videogames',
        source: 'retail_catalog',
        platformId: 34,
        rawTitle: 'LittleBigPlanet 3 - DLC MAY NOT INCLUDED',
        productType: '-PS4:USED',
      });
      expect(lbp?.raw_title).toBe('LittleBigPlanet 3');

      const neptunia = buildStorefrontCanonicalCandidate({
        store: 'Game Over Videogames',
        source: 'retail_catalog',
        platformId: 35,
        rawTitle:
          'Hyperdimension Neptunia - Sisters vs Sisters - Special Edition - Complete - JAPANESE IMPOROT',
        productType: '-PS5:USED',
      });
      expect(neptunia?.raw_title).toBe(
        'Hyperdimension Neptunia - Sisters vs Sisters - Special Edition',
      );
      expect(neptunia?.region).toBe('Japan');

      const comingSoon = buildStorefrontCanonicalCandidate({
        store: 'First Press Games',
        source: 'retail_catalog',
        platformId: 26,
        rawTitle:
          'Sydney Hunter and the Curse of the Mayan Nintendo Switch (Coming Soon)',
      });
      expect(comingSoon?.raw_title).toBe(
        'Sydney Hunter and the Curse of the Mayan',
      );

      for (const nonGame of [
        {
          store: 'J&L Game',
          title:
            'Turtle Beach Stealth 700 Gen 2 Wireless Gaming Headset - (XSX) Xbox Series X',
          productType: 'Video Games',
          tags: ['Headsets', 'Video Games', 'Xbox Series X'],
        },
        {
          store: 'J&L Game',
          title:
            'Nyko PlayStation 5 NP5-5000 Wired Headset - (PS5) PlayStation 5',
          productType: 'Video Games',
          tags: ['Gaming Headsets', 'Video Games'],
        },
        {
          store: 'CastleMania',
          title: 'Scalable Video Switch Remote',
          productType: 'Video Switch',
          tags: ['Featured Products'],
        },
        {
          store: 'Strictly Limited Games',
          title:
            'SMD/SG-inspired Aquario Storage Case Outer Box for NSW/PS5/PS4 games',
          tags: ['Merchandise', 'no game', 'Storage Case'],
        },
        {
          store: 'VGP',
          title: 'PowerA Rechargeable Battery Pack for Xbox Series X|S',
          productType: 'Xbox Series X',
          tags: ['Made in China'],
        },
        {
          store: 'Game Over Videogames',
          title:
            'PS5 Controller - Wireless - Sony (1st) Dual Sense - Sterling Silver - USED',
          productType: '-PS5:USED',
        },
        {
          store: 'Game Over Videogames',
          title: 'PS5 PC Riffmaster Wireless Guitar Controller - PDP - USED',
          productType: '-PS5:USED',
        },
        {
          store: 'Game Over Videogames',
          title: 'PS5 Stick Module For DualSense Edge (1st) - USED',
          productType: '-PS5:USED',
        },
        {
          store: 'Game Over Videogames',
          title:
            'Seagate Game Drive for Xbox Game Pass Special Edition 2TB (White)',
          productType: '-XB1:USED',
        },
        {
          store: 'Game Over Videogames',
          title: 'Rock Band 4 - Wireless Drums ONLY - complete with kick pedal',
          productType: '-XB1:USED',
        },
        {
          store: 'Game Over Videogames',
          title:
            'Final Fantasy XIV 14 Online - Heavensward - ACTIVATION CODE REQUIRED - NOT INCLUDED AND NOT AVAILABLE ONLINE',
          productType: '-PS4:USED',
        },
        {
          store: 'Game Over Videogames',
          title:
            "Sonic Mania - Collector's Edition - Complete in Box with Statue - GAME IS DLC",
          productType: '-XB1:USED',
        },
        {
          store: 'Game Over Videogames',
          title: 'PS4 XB1 Resident Evil 3 - Steelbook Edition - Steelbook Only',
          productType: '-PS4:USED',
        },
      ]) {
        expect(classifyStorefrontProduct(nonGame).isPhysicalGame).toBe(false);
      }

      expect(
        buildStorefrontCanonicalCandidate({
          store: 'Game Over Videogames',
          source: 'retail_catalog',
          platformId: 34,
          rawTitle: 'Final Fantasy XV 15 - Royal Edition - DLC NOT ON DISC',
          productType: '-PS4:USED',
        })?.raw_title,
      ).toBe('Final Fantasy XV 15 - Royal Edition');
      expect(
        buildStorefrontCanonicalCandidate({
          store: 'Game Over Videogames',
          source: 'retail_catalog',
          platformId: 49,
          rawTitle: 'Streets of Rage 4 (With Artbook and Keyring) - XB1',
          productType: '-XB1:USED',
        })?.raw_title,
      ).toBe('Streets of Rage 4');

      expect(cleanStorefrontTitle('Double Switch').cleanTitle).toBe(
        'Double Switch',
      );
      expect(
        cleanStorefrontTitle('Super Price Series: Block & Switch').cleanTitle,
      ).toBe('Super Price Series: Block & Switch');
      expect(
        cleanStorefrontTitle('Beast Of Reincarnation - Xbox Seriex X')
          .cleanTitle,
      ).toBe('Beast Of Reincarnation');

      const playExclusive = buildStorefrontCanonicalCandidate({
        store: 'VGP',
        source: 'retail_catalog',
        platformId: 33,
        rawTitle: 'Indigo 7: Quest for Love - PS VITA [PLAY EXCLUSIVES]',
        tags: ['USA', 'PS Vita'],
      });
      expect(playExclusive?.raw_title).toBe('Indigo 7: Quest for Love');
      expect(playExclusive?.region).toBe('Asia');
    });
  });
});
