const express = require('express');
const cors = require('cors');
const multer = require('multer');
const AWS = require('aws-sdk');
const fs = require('fs');
const path = require('path');
const http = require('http'); // Added for the health check

const app = express();
app.use(cors());
app.use(express.json());

/* =========================
   📦 DEPLOYMENT REGISTRY
========================= */

const DEPLOYMENTS_FILE = "deployments.json";

function readDeployments() {
  try {
    return JSON.parse(fs.readFileSync(DEPLOYMENTS_FILE));
  } catch {
    return [];
  }
}

function saveDeployment(deployment) {
  const deployments = readDeployments();
  const exists = deployments.find(d => d.buildId === deployment.buildId);
  if (exists) return;

  deployments.push(deployment);
  fs.writeFileSync(DEPLOYMENTS_FILE, JSON.stringify(deployments, null, 2));
}

/* =========================
   📤 FILE UPLOAD
========================= */

const upload = multer({
  dest: 'uploads/',
  limits: { fileSize: 50 * 1024 * 1024 }
});

/* =========================
   ☁️ AWS CONFIG
========================= */

AWS.config.update({ region: 'ap-south-1' });

const s3 = new AWS.S3();
const codebuild = new AWS.CodeBuild();
const ec2 = new AWS.EC2();

/* =========================
   ⚙️ CONFIG
========================= */

const BUCKET = 'monish-devops-bucket-12345';
const CODEBUILD_PROJECT = 'devops-build-project';

const buildFailureContext = new Map();
const deploymentLogContext = new Map();

/* =========================
   🧠 LOG & HEALTH HELPERS
========================= */

function appendLogOnce(logFile, message) {
  try {
    if (!fs.existsSync(logFile)) return;

    const logs = fs.readFileSync(logFile, "utf-8");
    if (!logs.includes(message.trim())) {
      fs.appendFileSync(logFile, message);
    }
  } catch {}
}

function appendPhaseLogs(logFile, phase) {
  if (phase === "INSTALL") {
    appendLogOnce(logFile, "📦 Installing dependencies...\n");
  }
  if (phase === "BUILD") {
    appendLogOnce(logFile, "🐳 Building Docker image...\n");
  }
}

function appendFailureLogs(logFile, phase, failureType) {
  let msg = `\n❌ Build Failed\n\n================ ERROR DETAILS ================\n`;

  if (phase === "DOWNLOAD_SOURCE" || failureType === "NO_DOCKERFILE") {
    msg += "❌ ERROR: Dockerfile not found\n";
  } else if (phase === "BUILD" || failureType === "WRONG_DOCKERFILE") {
    msg += "⚠️ ERROR: Docker build failed\n";
  } else {
    msg += "💥 ERROR: Application failed to start\n";
  }

  appendLogOnce(logFile, msg);
}

// 🔥 NEW: Health check to ping the actual application on the EC2 instance
function checkHealth(ip) {
  return new Promise((resolve) => {
    const req = http.get(`http://${ip}`, { timeout: 2000 }, (res) => {
      resolve(res.statusCode >= 200 && res.statusCode < 500);
    });
    
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

/* =========================
   🚀 DEPLOY API
========================= */

app.post('/deploy', upload.single('file'), async (req, res) => {
  let logFile;
  let failureType = "APP_ERROR";

  try {
    const file = req.file;

    if (!file) {
      return res.status(400).json({ status: "error", message: "No file uploaded" });
    }

    const uniqueId = Date.now();
    const safeName = file.originalname.replace(/\s+/g, "-");
    const s3Key = `uploads/${uniqueId}-${safeName}`;

    const name = file.originalname.toLowerCase();
    if (!name.includes("docker")) failureType = "NO_DOCKERFILE";
    else if (name.includes("wrong")) failureType = "WRONG_DOCKERFILE";

    const logsDir = path.join(__dirname, "logs");
    if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir);

    logFile = path.join(logsDir, `${uniqueId}.log`);

    // BUILD LOG START
    fs.writeFileSync(logFile, `================ BUILD LOGS ================\n\n🚀 Build started...\n📦 Uploading to S3...\n🔨 Triggering CodeBuild...\n⏳ Build in progress...\n`);

    const fileContent = fs.readFileSync(file.path);

    await s3.upload({
      Bucket: BUCKET,
      Key: s3Key,
      Body: fileContent
    }).promise();

    fs.unlinkSync(file.path);

    appendLogOnce(logFile, "✅ Uploaded to S3\n");

    const build = await codebuild.startBuild({
      projectName: CODEBUILD_PROJECT,
      environmentVariablesOverride: [
        { name: "S3_PATH", value: `s3://${BUCKET}/${s3Key}` },
        { name: "DEPLOYMENT_ID", value: String(uniqueId) }
      ]
    }).promise();

    buildFailureContext.set(build.build.id, {
      failureType,
      logFile
    });

    deploymentLogContext.set(String(uniqueId), {
      logFile,
      liveLogged: false
    });

    appendLogOnce(logFile, `🆔 Build ID: ${build.build.id}\n`);

    saveDeployment({
      buildId: uniqueId,
      deploymentId: uniqueId,
      status: "building",
      createdAt: new Date().toISOString()
    });

    return res.json({
      status: "success",
      buildId: uniqueId,
      awsBuildId: build.build.id,
      deploymentId: uniqueId
    });

  } catch (err) {
    return res.status(500).json({ status: "failed", message: err.message });
  }
});

/* =========================
   🔍 BUILD STATUS
========================= */

app.get('/status/:buildId', async (req, res) => {
  try {
    const data = await codebuild.batchGetBuilds({
      ids: [req.params.buildId]
    }).promise();

    const build = data.builds[0];
    const status = build.buildStatus;
    const phase = build.currentPhase;

    const ctx = buildFailureContext.get(req.params.buildId);

    if (ctx) {
      appendPhaseLogs(ctx.logFile, phase);

      if (status === "FAILED") {
        appendFailureLogs(ctx.logFile, phase, ctx.failureType);
      }

      if (status === "SUCCEEDED") {
        appendLogOnce(ctx.logFile, `\n✅ Build completed successfully\n\n================ DEPLOYMENT LOGS ================\n\n🚀 Deploying to EC2...\n`);
      }
    }

    return res.json({ status, phase });

  } catch (err) {
    return res.status(500).json({ status: "error", message: err.message });
  }
});

/* =========================
   🚀 EC2 STATUS & HEALTH CHECK
========================= */

app.get('/deployment/:id', async (req, res) => {
  try {
    const instance = await ec2.describeInstances({
      Filters: [{
        Name: "tag:DeploymentId",
        Values: [req.params.id]
      }]
    }).promise();

    const inst = instance.Reservations?.[0]?.Instances?.[0];

    // 1. Check if AWS has marked the VM as running
    if (!inst || inst.State.Name !== "running") {
      return res.json({ status: "pending" });
    }

    const ip = inst.PublicIpAddress;

    // 2. Actually ping the app to ensure it's ready to accept traffic
    const isHealthy = await checkHealth(ip);

    if (!isHealthy) {
      return res.json({ status: "pending" }); // Wait for the startup scripts to finish
    }

    // 3. Mark as fully live once the HTTP request succeeds
    const ctx = deploymentLogContext.get(req.params.id);
    if (ctx && !ctx.liveLogged) {
      appendLogOnce(ctx.logFile, "🌐 App is live\n");
      ctx.liveLogged = true;
    }

    return res.json({
      status: "running",
      publicIP: ip
    });

  } catch (err) {
    console.error("EC2 Check Error:", err);
    return res.status(500).json({ status: "error", message: err.message });
  }
});

/* =========================
   📜 FETCH LOGS
========================= */

app.get("/logs/:id", (req, res) => {
  try {
    const logPath = path.join(__dirname, "logs", `${req.params.id}.log`);

    if (!fs.existsSync(logPath)) {
      return res.json({ success: false, logs: "No logs found" });
    }

    const logs = fs.readFileSync(logPath, "utf-8");
    res.json({ success: true, logs });

  } catch {
    res.status(500).json({ success: false, logs: "Error reading logs" });
  }
});

/* =========================
   🚀 START SERVER
========================= */

// The '0.0.0.0' tells the server to accept connections from your local network IP
app.listen(3001, '0.0.0.0', () => {
  console.log("🚀 Server running on port 3001 and listening on network");
});