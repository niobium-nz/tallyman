/** Inputs are immutable job values loaded from the durable collection ledger. */
export interface ProviderJob {
  jobId: string;
  attemptId: string;
  keyword: string;
  target: { kind: 'place_id' | 'cid'; value: string };
  latitude: number;
  longitude: number;
  languageCode: string;
  device: 'desktop' | 'mobile';
  os: 'windows' | 'macos' | 'android' | 'ios';
  zoom: number;
  reservationMicrousd: number;
}

export type ProviderCredentials = {
  login: string;
  password: string;
} | { apiKeyBase64: string };

export type ProviderErrorCode =
  | 'invalid_request'
  | 'invalid_credentials'
  | 'http_error'
  | 'provider_error'
  | 'invalid_response'
  | 'unexpected_response'
  | 'invalid_ranks'
  | 'identity_conflict'
  | 'incomplete_identity'
  | 'insufficient_depth'
  | 'search_corrected'
  | 'response_too_large'
  | 'timeout'
  | 'transport_error';

export type PauseReason = 'credentials' | 'provider_budget' | 'unexpected_cost';

/** No raw provider text, search terms, credentials, or competitor details escape here. */
interface ProviderProvenance {
  providerTaskId: string | null;
  providerStatusCode: number | null;
  observedAt: string | null;
  actualCostMicrousd: number | null;
  organicCount: number;
  pauseCollection: boolean;
  pauseReason: PauseReason | null;
}

export type ProviderResult = ProviderProvenance & (
  | { state: 'succeeded'; outcome: 'ranked'; rank: number; errorCode: null }
  | { state: 'succeeded'; outcome: 'not_found'; rank: null; errorCode: null }
  | { state: 'failed' | 'unknown'; outcome: null; rank: null; errorCode: ProviderErrorCode }
);

export interface LiveTask {
  keyword: string;
  location_coordinate: string;
  language_code: string;
  device: ProviderJob['device'];
  os: ProviderJob['os'];
  zoom?: never;
  depth: 100;
  search_this_area: true;
  search_places: false;
  tag: string;
}

export interface LiveOptions {
  credentials: ProviderCredentials;
  /** Optional tighter limits; neither may exceed the hard provider envelope. */
  maxResponseBytes?: number;
  timeoutMs?: number;
  /** Inject a fixture transport in tests; the production default is global fetch. */
  fetch?: typeof globalThis.fetch;
}
