const http = require("http");
const fs = require("fs");
const path = require("path");
const https = require("https");

const LOG_FILE = path.join(__dirname, "conversions.log");
const CLICKS_FILE = path.join(__dirname, "clicks.log");
const PORT = process.env.PORT || 3000;

// === Chancer tracking / affiliate link ===
// Chancer runs on BetAffiliation ( /visit/?bta=<account>&nci=<creative> ).
// Our click id rides in BetAffiliation's affiliate sub-id param "mtag".
const TRACKING_URL = process.env.TRACKING_URL || "https://lets.gochancer.com/visit/?bta=35143&nci=5385&utm_campaign=PaidMedia";
const SUBID_PARAM = process.env.SUBID_PARAM || "mtag";

// === Meta ===
const PIXEL_ID = process.env.PIXEL_ID || "1901024307810207";
const CAPI_TOKEN = process.env.CAPI_TOKEN || "EAAmVHjrvSxgBTfq8mJAhv3ZAGutKHR5JUuzuDIwTNvNSpZC5YTMMkXe16DEaqpSkZB5vIF7i5kjXemC3MT7fY0v0ImZBpi14J0WPDILl7gFqgXRFsZAFSk5a6Vux9mBtBoOLfbFXdP670mvWC6ZAQZAS6IGfN40P4dl8UNroO1SoHzGaJE9ZCiyvoIIFvkY84rAzQwZDZD";

// IP fallback matching (default OFF to avoid phantom / mis-attributed conversions)
const ALLOW_IP_FALLBACK = process.env.ALLOW_IP_FALLBACK === "true";

const clickMap = {};
const ipMap = {};

function logToFile(file, data) {
  const entry = JSON.stringify({ ...data, timestamp: new Date().toISOString() }) + "\n";
  fs.appendFileSync(file, entry);
  console.log("Logged:", entry.trim());
}

function parseQuery(queryString) {
  const params = {};
  if (!queryString) return params;
  queryString.split("&").forEach(function(pair) {
    const parts = pair.split("=");
    const key = parts[0];
    const value = parts[1] || "";
    if (key) params[decodeURIComponent(key)] = decodeURIComponent(value);
  });
  return params;
}

// Reject unresolved macro literals (e.g. "{subid}", "%click_id%", "[clickid]")
function isUnresolvedMacro(v) {
  if (!v) return true;
  if (v.indexOf("{") !== -1 || v.indexOf("}") !== -1) return true;
  if (v.indexOf("%%") !== -1 || v.indexOf("${") !== -1) return true;
  if (v.charAt(0) === "[" || v.charAt(0) === "%") return true;
  return false;
}
function clean(v) { return isUnresolvedMacro(v) ? "" : v; }

function generateClickId() {
  return Date.now().toString(36) + Math.random().toString(36).substring(2, 8);
}

function getMetaEventName(event) {
  const e = (event || "").toLowerCase();
  if (e === "registration" || e === "reg" || e === "signup") return "CompleteRegistration";
  if (e === "deposit" || e === "dep" || e === "ftd" ||
      e === "first_deposit" || e === "firstdeposit") return "Purchase";
  return null;
}

function sendToMetaCAPI(eventName, fbclid, clickid, ip, useragent, depositAmount, currency, txid) {
  const userData = {};
  if (fbclid) userData.fbc = "fb.1." + Date.now() + "." + fbclid;
  if (ip) userData.client_ip_address = ip.replace("::ffff:", "");
  if (useragent) userData.client_user_agent = useragent;

  const eventId = (txid && !isUnresolvedMacro(txid)) ? ("chancer_" + txid) : (clickid + "_" + eventName);

  const eventPayload = {
    event_name: eventName,
    event_time: Math.floor(Date.now() / 1000),
    action_source: "website",
    event_id: eventId,
    user_data: userData
  };

  if (eventName === "Purchase") {
    var amt = (depositAmount && !isUnresolvedMacro(depositAmount)) ? parseFloat(depositAmount) : 0;
    eventPayload.custom_data = {
      currency: (currency && !isUnresolvedMacro(currency)) ? currency : "USD",
      value: isNaN(amt) ? 0 : amt
    };
  }

  const postData = JSON.stringify({ data: [eventPayload] });
  const options = {
    hostname: "graph.facebook.com",
    path: "/v18.0/" + PIXEL_ID + "/events?access_token=" + CAPI_TOKEN,
    method: "POST",
    headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(postData) }
  };

  const req = https.request(options, function(res) {
    let body = "";
    res.on("data", function(c) { body += c; });
    res.on("end", function() { console.log("Meta CAPI response:", body); });
  });
  req.on("error", function(e) { console.error("Meta CAPI error:", e.message); });
  req.write(postData);
  req.end();
}

const server = http.createServer(function(req, res) {
  const parts = req.url.split("?");
  const pathname = parts[0];
  const queryString = parts[1] || "";
  const params = parseQuery(queryString);
  const ip = req.socket.remoteAddress;

  if (pathname === "/" || pathname === "/health") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("OK");
    return;
  }

  if (pathname === "/click") {
    const clickid = generateClickId();
    const fbclid = clean(params.fbclid);
    const useragent = req.headers["user-agent"] || "";
    const utm_campaign = params.utm_campaign || "";
    const utm_source = params.utm_source || "";
    const utm_content = params.utm_content || "";

    clickMap[clickid] = { fbclid: fbclid, useragent: useragent, ip: ip,
      utm_campaign: utm_campaign, utm_source: utm_source, utm_content: utm_content };
    if (fbclid) ipMap[ip] = { fbclid: fbclid, useragent: useragent, clickid: clickid };

    logToFile(CLICKS_FILE, { clickid: clickid, fbclid: fbclid, utm_campaign: utm_campaign,
      utm_source: utm_source, utm_content: utm_content, ip: ip, useragent: useragent,
      ref: req.headers["referer"] || "" });

    var sep = TRACKING_URL.indexOf("?") === -1 ? "?" : "&";
    var redirectUrl = TRACKING_URL + sep + SUBID_PARAM + "=" + encodeURIComponent(clickid);
    res.writeHead(302, { Location: redirectUrl });
    res.end();
    return;
  }

  if (pathname === "/postback") {
    var clickid = params[SUBID_PARAM] || params.mtag || params.sub_aff_id || params.sub || params.subid ||
                  params.clickid || params.click_id || params.s2s || params.cid || "";
    if (isUnresolvedMacro(clickid)) clickid = "unknown";
    const event = (params.event || params.event_name || params.status || "unknown").toLowerCase();
    const txid = clean(params.txid || params.txn || params.transaction_id || params.trans_id || params.player_id);
    var depositAmount = params.amount || params.deposit_amount || params.payout || params.sum || "";
    if (isUnresolvedMacro(depositAmount)) depositAmount = "";
    var currency = params.currency || "";
    if (isUnresolvedMacro(currency)) currency = "";

    let clickData = clickMap[clickid] || {};
    let fbclid = clickData.fbclid || "";
    let useragent = clickData.useragent || "";
    let matchMethod = "clickid";

    if (ALLOW_IP_FALLBACK && ((!fbclid) || clickid === "unknown") && ipMap[ip]) {
      clickData = ipMap[ip];
      fbclid = clickData.fbclid || "";
      useragent = clickData.useragent || "";
      matchMethod = "ip_fallback";
    }

    logToFile(LOG_FILE, { clickid: clickid, event: event, txid: txid,
      depositAmount: depositAmount, currency: currency,
      fbclid: fbclid, matchMethod: matchMethod, ip: ip });

    const metaEventName = getMetaEventName(event);
    if (metaEventName) {
      sendToMetaCAPI(metaEventName, fbclid, clickid, ip, useragent, depositAmount, currency, txid);
      console.log("Sent to Meta CAPI:", metaEventName, "| event:", event,
        "| match:", matchMethod, "| fbclid:", fbclid ? "YES" : "NO");
    } else {
      console.log("Postback ignored (unmapped event):", event);
    }

    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("OK");
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not found");
});

server.listen(PORT, function() {
  console.log("Chancer postback server running on port " + PORT);
});
