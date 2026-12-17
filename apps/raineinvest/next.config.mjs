/** @type {import('next').NextConfig} */
export default {
  // Standalone output is used by the Docker image; Vercel ignores it.
  output: "standalone",
  // Server Actions keep Next.js's default same-origin check. Don't add
  // allowedOrigins: ['*'], which turns that CSRF protection off.
};
