import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

interface AssetGroup {
  name: string;
  installMode: string;
  updateMode?: string;
  resources: {
    files: string[];
  };
}

interface DataGroup {
  name: string;
  version?: number;
  urls: string[];
  cacheConfig: {
    maxSize: number;
    maxAge: string;
    timeout: string;
    strategy: string;
  };
}

interface NgswConfig {
  assetGroups: AssetGroup[];
  dataGroups: DataGroup[];
}

describe('Service Worker Configuration (ngsw-config.json)', () => {
  it('should enforce long-lived caching policies for offline support', () => {
    // Read the ngsw-config.json file directly from the filesystem
    const configPath = path.resolve(__dirname, '../src/ngsw-config.json');
    const configRaw = fs.readFileSync(configPath, 'utf-8');
    const config = JSON.parse(configRaw) as NgswConfig;

    // 1. Verify the 'api-freshness' dataGroup exists, has a 30d maxAge, and NEVER caches user-personalized collection payloads in shared CacheStorage
    const apiGroup = config.dataGroups.find((g) => g.name === 'api-freshness');
    expect(apiGroup).toBeDefined();
    expect(apiGroup?.version).toBe(2);
    expect(apiGroup?.cacheConfig.maxAge).toBe('30d');
    expect(apiGroup?.urls).toContain('/api/platforms');
    expect(apiGroup?.urls).not.toContain('/api/games');
    expect(apiGroup?.urls).not.toContain('/api/games/**');
    expect(apiGroup?.urls).not.toContain('/api/toys');
    expect(apiGroup?.urls).not.toContain('/api/toys/**');

    // 2. Verify the 'external-assets' dataGroup exists, has 30d maxAge, and a large maxSize
    const extGroup = config.dataGroups.find(
      (g) => g.name === 'external-assets',
    );
    expect(extGroup).toBeDefined();
    expect(extGroup?.cacheConfig.maxAge).toBe('30d');
    expect(extGroup?.cacheConfig.maxSize).toBeGreaterThanOrEqual(5000);
    expect(extGroup?.cacheConfig.strategy).toBe('performance');

    // 3. Verify that important external domains are included in the cache
    const urls = extGroup?.urls || [];
    expect(urls).toContain('https://images.igdb.com/**');
    expect(urls).toContain('https://*.amiiboapi.com/**');

    // 4. Verify retired /toys/** assets are excluded from prefetch 'assets' and cached lazily in 'toy-art'
    const assetsGroup = config.assetGroups.find((g) => g.name === 'assets');
    expect(assetsGroup).toBeDefined();
    expect(assetsGroup?.resources.files).toContain('!/toys/**');

    const toyArtGroup = config.assetGroups.find((g) => g.name === 'toy-art');
    expect(toyArtGroup).toBeDefined();
    expect(toyArtGroup?.installMode).toBe('lazy');
    expect(toyArtGroup?.updateMode).toBe('lazy');
    expect(toyArtGroup?.resources.files).toContain('/toys/**');
  });

  it('disables Beasties inlineCritical CSS in angular.json so strict script-src self CSP never blocks global styles', () => {
    const angularJsonPath = path.resolve(__dirname, '../angular.json');
    const angularJson = JSON.parse(
      fs.readFileSync(angularJsonPath, 'utf-8'),
    ) as {
      projects: {
        tracker: {
          architect: {
            build: {
              configurations: {
                production: {
                  optimization?: {
                    styles?: { inlineCritical?: boolean };
                  };
                };
              };
            };
          };
        };
      };
    };
    expect(
      angularJson.projects.tracker.architect.build.configurations.production
        .optimization?.styles?.inlineCritical,
    ).toBe(false);
  });
});
