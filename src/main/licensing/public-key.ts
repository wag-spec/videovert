/**
 * The licence-signing public key.
 *
 * Replace this before your first release: run `npm run keygen -- keygen`, keep
 * the private key somewhere you will still have in five years, and paste the
 * public half here. Shipping the placeholder means every licence check fails.
 *
 * This value is public by design — it only verifies signatures, it cannot
 * create them.
 */
export const LICENSE_PUBLIC_KEY_PEM = process.env.VL_PUBLIC_KEY ?? ''

export function hasLicensingConfigured(): boolean {
  return LICENSE_PUBLIC_KEY_PEM.includes('BEGIN PUBLIC KEY')
}
