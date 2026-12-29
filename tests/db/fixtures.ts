import pilot from '../../docs/design/contracts/pilot.example.json';
import type { TrackerConfig } from '../../src/db/config';
export function configFixture(): TrackerConfig {
  const config = structuredClone(pilot) as TrackerConfig;
  config.business = {
    id: 'fixture-business', name: 'Synthetic fixture', target: { kind: 'place_id', value: 'FixturePlaceId123' },
    referenceCid: '11400809443112171936', centre: { latitude: -36.9, longitude: 174.75 },
    identityProvenance: 'Synthetic test identity, never submit to a provider',
  };
  config.keywords = ['fixture one', 'fixture two', 'fixture three', 'fixture four', 'fixture five'];
  return config;
}
