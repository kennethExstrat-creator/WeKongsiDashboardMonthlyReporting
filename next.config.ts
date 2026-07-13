import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  experimental: {
    serverActions: {
      // The monthly member export is ~10 MB of CSV and it is uploaded through a
      // Server Action (uploadAndPreview). Next's DEFAULT body limit for Server
      // Actions is 1 MB — every real import would be rejected with a 413 before
      // the action body ever runs, i.e. before the admin check, before the header
      // check, before anything this app could report on sensibly.
      //
      // Keep this in step with MAX_BYTES in src/components/ImportWizard.tsx, which
      // is the client-side guard that stops an oversized file ever being sent.
      bodySizeLimit: '32mb',
    },
  },
};

export default nextConfig;
