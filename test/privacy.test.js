// Stage 5.4a: the privacy policy carries the disclosures Google requires for AdSense and
// Google Analytics, lists only the services the code uses, keeps the EEA/UK/Swiss consent
// wording conditional (no consent message exists until Stage 5.4b), and the home page's
// AdSense tag stays exactly as it was (the AdSense site review relies on it).
// Static file checks only: no server, no browser, no network.
require("./isolatedUploads"); // every test file runs with an isolated uploads folder (uploadsDir.test.js)
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const PAGES = path.join(__dirname, "..", "public", "pages");
const read = name => fs.readFileSync(path.join(PAGES, name), "utf8").replace(/\r\n/g, "\n");
const html = read("privacy.html");
const main = html.slice(html.indexOf("<main"), html.indexOf("</main>"));
const text = main.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ");

describe("privacy policy (Stage 5.4a)", () => {
  it("has a dated effective date in the 'December 14, 2026' format", () => {
    assert.match(main, /<strong>Effective Date:<\/strong> (January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, 20\d\d</);
    assert.doesNotMatch(main, /January 1, 2026/, "the old effective date is gone");
  });

  it("states Google's required advertising disclosures with working opt-out links", () => {
    assert.match(text, /Third-party vendors, including Google, use cookies to serve ads based on your previous visits to this website or other websites\./);
    assert.match(text, /Google's use of advertising cookies enables it and its partners to serve ads to you based on your visits to this site and\/or other sites on the internet\./);
    assert.match(main, /<a href="https:\/\/adssettings\.google\.com">Google Ads Settings<\/a>/);
    assert.match(main, /<a href="https:\/\/www\.aboutads\.info">www\.aboutads\.info<\/a>/);
    assert.match(text, /We do not use any other advertising network\./);
  });

  it("discloses Google Analytics with Google's partner-sites page and the opt-out add-on", () => {
    assert.match(main, /<a href="https:\/\/policies\.google\.com\/technologies\/partner-sites">/);
    assert.match(main, /<a href="https:\/\/tools\.google\.com\/dlpage\/gaoptout">/);
  });

  it("keeps the EEA/UK/Swiss consent wording conditional", () => {
    assert.match(text, /Where Google's consent message is shown to you, it asks for your choices before advertising and analytics cookies are used, and you can change them later with the Privacy choices link shown at the bottom of the page\./);
    assert.match(text, /Our legal bases for using your information are: to provide the service you ask for \(your account and the files you convert\); our legitimate interest in keeping the site secure \(security and rate-limit data\); and your consent for analytics and advertising cookies, where Google's consent message applies\./);
    assert.doesNotMatch(text, /we (use|show|display) a consent (message|tool|banner)|consent tool will be added/i, "no unconditional consent claim");
  });

  it("lists exactly the services the code uses, by what they do", () => {
    const services = [...main.matchAll(/<li><strong>([^<:]+):<\/strong>/g)].map(m => m[1])
      .filter(name => ["Render", "Cloudflare", "MongoDB Atlas", "Resend", "Google"].includes(name));
    assert.deepEqual(services, ["Render", "Cloudflare", "MongoDB Atlas", "Resend", "Google"]);
    assert.match(text, /Your information may be processed outside your country, including in the United States\./);
  });

  it("covers children under 13, or under 16 in the EEA", () => {
    assert.match(text, /not directed at children under 13, or under 16 in the European Economic Area, and we do not knowingly collect their personal information\./);
  });

  it("does not over-promise on files or security", () => {
    assert.doesNotMatch(text, /100% secure|never stored|military|bank-level|guarantee/i);
  });
});

describe("home page AdSense tag (Stage 5.4a)", () => {
  it("is unchanged, and the first script in <head> after consent.js (Stage 5.4b-1)", () => {
    const home = read("index.html");
    const tag = '<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-8808252580433469" crossorigin="anonymous"></script>';
    assert.equal(home.split(tag).length, 2, "exactly one AdSense tag");
    const head = home.slice(home.indexOf("<head>"), home.indexOf("</head>"));
    const scripts = [...head.matchAll(/<script[^>]*><\/script>/g)].map(m => m[0]);
    assert.equal(scripts[0], "<script src=\"/js/core/consent.js?v=1\"></script>", "consent defaults come first");
    assert.equal(scripts[1], tag, "the unchanged AdSense tag is the next script");
  });
});
