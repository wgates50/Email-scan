/** @type {import('next').NextConfig} */
const nextConfig = {
  // imapflow opens raw TCP sockets and must run in the Node.js runtime;
  // mailparser does dynamic requires. Keep both out of the bundle.
  serverExternalPackages: ["imapflow", "mailparser"],
};

export default nextConfig;
