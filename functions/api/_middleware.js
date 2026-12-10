import { createAccessGuard } from "../../shared/access-auth.js";

/**
 * Every /api/* request passes through Cloudflare Access verification first.
 * See shared/access-auth.js for the rules and the environment variables it needs.
 */
export const onRequest = createAccessGuard();
