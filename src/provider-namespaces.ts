// Provider namespaces the server's webhooks join on `external_ids`. MUST match
// the server's list.
// One constant for both entry points (datalyr-sdk.ts and datalyr-sdk-expo.ts);
// pinned by tests/provider-namespaces.test.ts.
export const KNOWN_EXTERNAL_NAMESPACES: readonly string[] = [
  'revenuecat', 'superwall', 'stripe', 'shopify', 'whop', 'checkoutchamp',
  'clickfunnels', 'firebase',
  'klaviyo',
  'iclosed', 'commas', 'hubspot', 'calendly',
];
