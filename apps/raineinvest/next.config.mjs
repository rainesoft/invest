// Server Actions reject requests whose Origin does not match the Host. Only
// list extra hosts here when the app sits behind a proxy that rewrites Host,
// e.g. SERVER_ACTIONS_ALLOWED_ORIGINS="invest.example.com,www.invest.example.com".
// Never use '*': it disables the CSRF protection for every server action.
const serverActionsAllowedOrigins = (process.env.SERVER_ACTIONS_ALLOWED_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter((origin) => origin && origin !== '*');

export default {
  output: "standalone",
  ...(serverActionsAllowedOrigins.length > 0
    ? { experimental: { serverActions: { allowedOrigins: serverActionsAllowedOrigins } } }
    : {}),
  async redirects() {
    return [
      {
        source: '/research',
        destination: '/admin/research',
        permanent: true,
      },
      {
        source: '/opportunities',
        destination: '/admin/signals',
        permanent: true,
      },
    ];
  },
};
