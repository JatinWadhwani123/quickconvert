// The real client IP behind Cloudflare → Render.
//
// With TRUST_PROXY=1, req.ip is the address that connected to Render's proxy. When
// the site is reached through Cloudflare that is a Cloudflare edge server, shared by
// thousands of visitors, so rate limits keyed on it would lump them together. In
// that case, and only that case, Cloudflare's CF-Connecting-IP header carries the
// visitor's address. A request sent straight to the *.onrender.com origin comes from
// a non-Cloudflare address, and its (attacker-controlled) CF-Connecting-IP is ignored.
const net = require("net");

const env = require("../config/env");

// https://www.cloudflare.com/ips/ (override with CLOUDFLARE_IP_RANGES).
const CLOUDFLARE_RANGES = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22",
  "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20",
  "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
  "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32",
  "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32"
];

function buildList(ranges) {
  const list = new net.BlockList();
  for (const range of ranges) {
    const [address, prefix] = range.trim().split("/");
    const type = net.isIPv6(address) ? "ipv6" : "ipv4";
    if (!net.isIP(address)) continue;
    list.addSubnet(address, Number(prefix), type);
  }
  return list;
}

const cloudflare = buildList(env.CLOUDFLARE_IP_RANGES ? env.CLOUDFLARE_IP_RANGES.split(",") : CLOUDFLARE_RANGES);

function normalize(ip) {
  const value = String(ip || "");
  return value.startsWith("::ffff:") && net.isIPv4(value.slice(7)) ? value.slice(7) : value;
}

function isCloudflare(ip) {
  const value = normalize(ip);
  const type = net.isIPv4(value) ? "ipv4" : net.isIPv6(value) ? "ipv6" : null;
  return Boolean(type) && cloudflare.check(value, type);
}

function clientIp(req) {
  const peer = normalize(req.ip || req.socket?.remoteAddress);
  if (env.TRUST_CLOUDFLARE && isCloudflare(peer)) {
    const forwarded = normalize(String(req.get("cf-connecting-ip") || "").trim());
    if (net.isIP(forwarded)) return forwarded;
  }
  return peer;
}

module.exports = { clientIp, isCloudflare, CLOUDFLARE_RANGES };
