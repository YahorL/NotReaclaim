/** Authorization codes: single use, at most 60 s. */
export const CODE_TTL_MS = 60_000;
/** Access tokens (`nra_`): 1 h. */
export const ACCESS_TTL_MS = 3_600_000;
/** Refresh tokens (`nrr_`): 30 days idle, rotated on every use. */
export const REFRESH_TTL_MS = 30 * 86_400_000;
/** The signed tx token that carries an authorization request through Google and consent. */
export const TX_TTL = '10m';
