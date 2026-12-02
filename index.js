/**
 * Project: Scan to Print — PC Print Agent
 * Developer: Mujahidul Islam (@mujahidulislam66)
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const http = require("http");
const crypto = require("crypto");
const { execFile } = require("child_process");

const APP_DIR = __dirname;
const CONFIG_PATH = path.join(APP_DIR, "shop-config.json");
const TEMP_DIR = path.join(APP_DIR, "temp_jobs");
const AUTH_PORT = 4545;

fs.mkdirSync(TEMP_DIR, { recursive: true });

let pdfToPrinter = null;
try {
  pdfToPrinter = require("pdf-to-printer");
} catch {
  console.warn("pdf-to-printer not found in pc-app. Run 'npm install pdf-to-printer' inside pc-app.");
}

function getOrCreatePcId() {
  const host = os.hostname() || "PC";
  const user = os.userInfo()?.username || "USER";
  const raw = `${host}-${user}`;
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 12).toUpperCase();
}

const PC_ID = getOrCreatePcId();

function loadConfig() {
  const fallback = {
    server_url: "http://localhost:4000",
    shop_code: "",
    access_key: "",
    shop_name: "",
    printer_name: "",
    pc_id: PC_ID,
  };

  try {
    if (!fs.existsSync(CONFIG_PATH)) {
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(fallback, null, 2), "utf8");
      return fallback;
    }
    const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    return {
      server_url: String(parsed.server_url || fallback.server_url).replace(/\/+$/, ""),
      shop_code: String(parsed.shop_code || "").trim().toUpperCase(),
      access_key: String(parsed.access_key || "").trim(),
      shop_name: String(parsed.shop_name || "").trim(),
      printer_name: String(parsed.printer_name || "").trim(),
      pc_id: String(parsed.pc_id || PC_ID).trim() || PC_ID,
    };
  } catch {
    return fallback;
  }
}

function saveConfig(nextCfg) {
  const clean = {
    server_url: String(nextCfg.server_url || "http://localhost:4000").replace(/\/+$/, ""),
    shop_code: String(nextCfg.shop_code || "").trim().toUpperCase(),
    access_key: String(nextCfg.access_key || "").trim(),
    shop_name: String(nextCfg.shop_name || "").trim(),
    printer_name: String(nextCfg.printer_name || "").trim(),
    pc_id: String(nextCfg.pc_id || PC_ID).trim() || PC_ID,
  };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(clean, null, 2), "utf8");
  return clean;
}

let config = loadConfig();

function detectWindowsPrinters() {
  return new Promise((resolve) => {
    const psCmd = "Get-Printer | Select-Object -ExpandProperty Name";
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psCmd],
      { timeout: 15000 },
      (err, stdout) => {
        if (err) return resolve([]);
        const list = String(stdout || "")
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        resolve(list);
      }
    );
  });
}

async function postJson(urlStr, payload) {
  const res = await fetch(urlStr, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

async function syncPrintersNow() {
  if (!config.shop_code || !config.access_key) return;
  const printers = await detectWindowsPrinters();
  try {
    const resp = await postJson(`${config.server_url}/api/pc/printers`, {
      shop_code: config.shop_code,
      access_key: config.access_key,
      printers,
      pc_id: config.pc_id,
    });
    if (resp.selected_printer && resp.selected_printer !== config.printer_name) {
      config = saveConfig({ ...config, printer_name: resp.selected_printer });
    }
    console.log(`Synced ${printers.length} printers for ${config.shop_code}.`);
  } catch (err) {
    console.error("Printer sync error:", err.message);
  }
}

async function downloadFile(urlStr, destPath) {
  const res = await fetch(urlStr);
  if (!res.ok) {
    throw new Error(`Download failed (${res.status})`);
  }
  const arrayBuf = await res.arrayBuffer();
  fs.writeFileSync(destPath, Buffer.from(arrayBuf));
}

function safeUnlink(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore
  }
}

async function printJobItem(job, serverSelectedPrinter) {
  const printerName = config.printer_name || serverSelectedPrinter || "";
  if (!printerName) {
    throw new Error("কোনো প্রিন্টার সিলেক্ট করা হয়নি।");
  }
  if (!pdfToPrinter || typeof pdfToPrinter.print !== "function") {
    throw new Error("pdf-to-printer প্যাকেজ লোড হয়নি।");
  }

  const ext = String(job.file_ext || path.extname(job.original_name || "") || "").toLowerCase();
  const rawPath = path.join(TEMP_DIR, `${job.id}_${job.original_name || "file"}${ext && !job.original_name?.toLowerCase().endsWith(ext) ? `.${ext}` : ""}`);

  const fileUrl = `${config.server_url}/api/pc/file/${encodeURIComponent(job.id)}?shop_code=${encodeURIComponent(
    config.shop_code
  )}&access_key=${encodeURIComponent(config.access_key)}&pc_id=${encodeURIComponent(config.pc_id)}`;

  await downloadFile(fileUrl, rawPath);

  try {
    const copies = Math.max(1, Number(job.copies || 1));
    await pdfToPrinter.print(rawPath, {
      printer: printerName,
      copies,
      silent: true,
    });

    await postJson(`${config.server_url}/api/pc/printed`, {
      shop_code: config.shop_code,
      access_key: config.access_key,
      job_id: job.id,
      status: "printed",
    });
    console.log(`Printed: ${job.original_name} -> ${printerName}`);
  } catch (err) {
    await postJson(`${config.server_url}/api/pc/printed`, {
      shop_code: config.shop_code,
      access_key: config.access_key,
      job_id: job.id,
      status: "failed",
    }).catch(() => {});
    throw err;
  } finally {
    safeUnlink(rawPath);
  }
}

let isPolling = false;

async function pollApprovedJobs() {
  if (isPolling) return;
  if (!config.shop_code || !config.access_key) return;

  isPolling = true;
  try {
    const url = `${config.server_url}/api/pc/approved-jobs?shop_code=${encodeURIComponent(
      config.shop_code
    )}&access_key=${encodeURIComponent(config.access_key)}&pc_id=${encodeURIComponent(config.pc_id)}`;

    const res = await fetch(url);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error("Poll error:", data.error || res.status);
      return;
    }

    if (data.selectedPrinter && data.selectedPrinter !== config.printer_name) {
      config = saveConfig({ ...config, printer_name: data.selectedPrinter });
    }

    if (!data.canPrint) {
      console.log(`Printing paused: ${data.message || data.reason || "Trial/Subscription ended"}`);
      return;
    }

    const jobs = Array.isArray(data.jobs) ? data.jobs : [];
    for (const job of jobs) {
      try {
        await printJobItem(job, data.selectedPrinter);
      } catch (jobErr) {
        console.error(`Print failed for [${job.original_name}]:`, jobErr.message);
      }
    }
  } catch (err) {
    console.error("Network poll error:", err.message);
  } finally {
    isPolling = false;
  }
}

function openBrowser(url) {
  if (process.platform === "win32") {
    execFile("cmd.exe", ["/c", "start", "", url], { windowsHide: true }, () => {});
  }
}

function startLocalAuthServer() {
  const html = `<!DOCTYPE html>
<html lang="bn">
<head>
  <meta charset="UTF-8" />
  <title>Scan to Print — PC Setup</title>
  <style>
    body { font-family: Arial, sans-serif; background: #f1f5f9; margin: 0; padding: 24px; color: #0f172a; }
    .box { max-width: 440px; margin: 24px auto; background: #fff; padding: 22px; border-radius: 12px; box-shadow: 0 4px 14px rgba(0,0,0,0.08); }
    h2 { margin: 0 0 6px; color: #0284c7; }
    p { margin: 0 0 14px; font-size: 13px; color: #475569; }
    .tabs { display: flex; gap: 8px; margin-bottom: 14px; }
    .tab { flex: 1; padding: 9px; border: none; border-radius: 8px; font-weight: bold; cursor: pointer; background: #e2e8f0; color: #0f172a; }
    .tab.active { background: #0284c7; color: #fff; }
    label { display: block; font-size: 13px; font-weight: bold; margin-top: 10px; margin-bottom: 4px; }
    input, button.submit { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #cbd5e1; font-size: 14px; }
    button.submit { margin-top: 14px; border: none; background: #16a34a; color: #fff; font-weight: bold; cursor: pointer; }
    .msg { margin-top: 12px; font-size: 13px; font-weight: bold; }
  </style>
</head>
<body>
  <div class="box">
    <h2>Scan to Print — PC Agent</h2>
    <p>কোনো কোড বা Key লাগবে না—মোবাইল নম্বর ও PIN দিয়ে Sign In বা Sign Up করুন।</p>
    <div class="tabs">
      <button type="button" id="tIn" class="tab active" onclick="setMode('signin')">Sign In</button>
      <button type="button" id="tUp" class="tab" onclick="setMode('signup')">Sign Up (৩ দিন ফ্রি)</button>
    </div>
    <form id="f">
      <div id="nameWrap" style="display:none;">
        <label>দোকানের নাম</label>
        <input type="text" id="shop_name" placeholder="যেমন: নিলা প্রিন্টার্স" />
      </div>
      <label>মোবাইল নম্বর</label>
      <input type="text" id="owner_phone" placeholder="01XXXXXXXXX" required />
      <label>PIN (৪–৬ সংখ্যা)</label>
      <input type="password" id="owner_pin" placeholder="যেমন: 1234" required />
      <label>Server URL</label>
      <input type="text" id="server_url" value="${config.server_url}" required />
      <button type="submit" class="submit">কানেক্ট ও সেভ করুন</button>
    </form>
    <div id="msg" class="msg"></div>
  </div>
  <script>
    let mode = "signin";
    function setMode(m) {
      mode = m;
      document.getElementById("tIn").classList.toggle("active", m === "signin");
      document.getElementById("tUp").classList.toggle("active", m === "signup");
      document.getElementById("nameWrap").style.display = m === "signup" ? "block" : "none";
    }
    document.getElementById("f").addEventListener("submit", async (e) => {
      e.preventDefault();
      const msgEl = document.getElementById("msg");
      msgEl.style.color = "#0284c7";
      msgEl.textContent = "কানেক্ট হচ্ছে...";
      try {
        const res = await fetch("/api/local-auth", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            mode,
            shop_name: document.getElementById("shop_name").value.trim(),
            owner_phone: document.getElementById("owner_phone").value.trim(),
            owner_pin: document.getElementById("owner_pin").value.trim(),
            server_url: document.getElementById("server_url").value.trim(),
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          msgEl.style.color = "#dc2626";
          msgEl.textContent = data.error || "ব্যর্থ হয়েছে।";
          return;
        }
        msgEl.style.color = "#16a34a";
        msgEl.textContent = "সফলভাবে কানেক্ট হয়েছে! এই ট্যাব বন্ধ করতে পারেন।";
      } catch {
        msgEl.style.color = "#dc2626";
        msgEl.textContent = "কানেক্ট করা যায়নি।";
      }
    });
  </script>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/api/local-auth") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        try {
          const parsed = JSON.parse(body || "{}");
          const srvUrl = String(parsed.server_url || config.server_url).replace(/\/+$/, "");
          const authResp = await postJson(`${srvUrl}/api/shop/auth`, {
            mode: parsed.mode,
            shop_name: parsed.shop_name,
            owner_phone: parsed.owner_phone,
            owner_pin: parsed.owner_pin,
            pc_id: config.pc_id,
          });

          config = saveConfig({
            ...config,
            server_url: srvUrl,
            shop_code: authResp.shop_code,
            access_key: authResp.access_key,
            shop_name: authResp.shop_name,
          });

          await syncPrintersNow();
          await pollApprovedJobs();

          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, shop_code: config.shop_code }));
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });

  server.listen(AUTH_PORT, "127.0.0.1", () => {
    console.log(`PC Login/Signup page: http://127.0.0.1:${AUTH_PORT}`);
    if (!config.shop_code || !config.access_key) {
      openBrowser(`http://127.0.0.1:${AUTH_PORT}`);
    }
  });
}

console.log(`Scan to Print Agent starting | PC_ID: ${PC_ID}`);
startLocalAuthServer();

if (config.shop_code && config.access_key) {
  syncPrintersNow();
  pollApprovedJobs();
}

setInterval(() => {
  if (config.shop_code && config.access_key) {
    syncPrintersNow();
  }
}, 20000);

setInterval(() => {
  if (config.shop_code && config.access_key) {
    pollApprovedJobs();
  }
}, 4000);