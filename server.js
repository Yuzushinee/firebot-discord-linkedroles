// Service de liaison Twitch -> Discord Linked Roles
// pour le VIP temporaire Firebot.
//
// Ce service fait trois choses :
//  1. Il gère le clic "Vérifier" du viewer (page /verify puis /callback),
//     qui échange un code OAuth Discord contre un token, récupère l'ID
//     Discord du viewer, et le lie à son pseudo Twitch.
//  2. Il expose /grant et /revoke, deux routes que Firebot appelle
//     (via l'effet HTTP Request) pour dire "ce viewer a un VIP actif"
//     ou "son VIP est expiré".
//  3. Il pousse ces informations à Discord sous forme de métadonnées
//     de rôle lié, ce que Discord va ensuite vérifier tout seul pour
//     accorder ou retirer le rôle Discord automatiquement.

const express = require("express");
const fs = require("fs");
const path = require("path");

const app = express();
app.use(express.json());

// --- Configuration (voir .env.example pour la liste complète) ---
const {
  DISCORD_CLIENT_ID,
  DISCORD_CLIENT_SECRET,
  DISCORD_BOT_TOKEN,
  DISCORD_APPLICATION_ID,
  DISCORD_REDIRECT_URI,
  API_KEY,
  PORT = 3000,
} = process.env;

const REQUIRED_ENV = [
  "DISCORD_CLIENT_ID",
  "DISCORD_CLIENT_SECRET",
  "DISCORD_BOT_TOKEN",
  "DISCORD_APPLICATION_ID",
  "DISCORD_REDIRECT_URI",
  "API_KEY",
];
for (const key of REQUIRED_ENV) {
  if (!process.env[key]) {
    console.warn(`[ATTENTION] La variable d'environnement ${key} n'est pas définie.`);
  }
}

// --- Petit stockage fichier (suffisant pour ce volume) ---
// Structure : { "<pseudo_twitch_en_minuscules>": { discordId, accessToken, refreshToken, expiresAt } }
const DB_PATH = path.join(__dirname, "tokens.json");

function readDb() {
  try {
    return JSON.parse(fs.readFileSync(DB_PATH, "utf8"));
  } catch {
    return {};
  }
}

function writeDb(db) {
  fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2));
}

// --- Vérification de la clé API pour les routes appelées par Firebot ---
function requireApiKey(req, res, next) {
  const key = req.header("X-Api-Key");
  if (!key || key !== API_KEY) {
    return res.status(401).json({ error: "Clé API manquante ou invalide." });
  }
  next();
}

// --- Étape 1 : le viewer clique sur son lien personnalisé ---
// Ce lien est généré par Firebot au moment de l'achat, par exemple :
// https://TON-SERVICE.onrender.com/verify?twitch=PseudoDuViewer
app.get("/verify", (req, res) => {
  const twitch = (req.query.twitch || "").trim();
  if (!twitch) {
    return res.status(400).send("Paramètre 'twitch' manquant dans le lien.");
  }

  const state = Buffer.from(twitch.toLowerCase()).toString("base64url");
  const params = new URLSearchParams({
    client_id: DISCORD_CLIENT_ID,
    redirect_uri: DISCORD_REDIRECT_URI,
    response_type: "code",
    scope: "identify role_connections.write",
    state,
    prompt: "consent",
  });

  res.redirect(`https://discord.com/oauth2/authorize?${params.toString()}`);
});

// --- Étape 2 : Discord renvoie le viewer ici après son autorisation ---
app.get("/callback", async (req, res) => {
  const { code, state } = req.query;
  if (!code || !state) {
    return res.status(400).send("Réponse Discord incomplète, réessaie depuis Twitch.");
  }

  let twitch;
  try {
    twitch = Buffer.from(state, "base64url").toString("utf8");
  } catch {
    return res.status(400).send("Lien invalide, redemande un lien depuis Twitch.");
  }

  try {
    // Échange le code contre un token d'accès
    const tokenRes = await fetch("https://discord.com/api/v10/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: DISCORD_CLIENT_ID,
        client_secret: DISCORD_CLIENT_SECRET,
        grant_type: "authorization_code",
        code,
        redirect_uri: DISCORD_REDIRECT_URI,
      }),
    });
    const tokenData = await tokenRes.json();
    if (!tokenRes.ok) {
      console.error("Erreur échange token:", tokenData);
      return res.status(502).send("Discord a refusé l'échange du code. Réessaie.");
    }

    // Récupère l'identité Discord du viewer
    const userRes = await fetch("https://discord.com/api/v10/users/@me", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const user = await userRes.json();

    // Enregistre / met à jour le lien Twitch <-> Discord
    const db = readDb();
    db[twitch.toLowerCase()] = {
      discordId: user.id,
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token,
      expiresAt: Date.now() + tokenData.expires_in * 1000,
    };
    writeDb(db);

    // Initialise la métadonnée à "false" ; Firebot l'activera juste après via /grant
    await pushMetadata(db[twitch.toLowerCase()], false);

    res.send(
      `<p>Compte Discord lié avec succès pour <b>${twitch}</b> ! Tu peux fermer cette page et retourner sur Twitch.</p>`
    );
  } catch (err) {
    console.error(err);
    res.status(500).send("Erreur inattendue, réessaie dans un instant.");
  }
});

// --- Rafraîchit le token d'accès d'un viewer si besoin ---
async function ensureFreshToken(entry) {
  if (Date.now() < entry.expiresAt - 60_000) return entry; // encore valide

  const tokenRes = await fetch("https://discord.com/api/v10/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: DISCORD_CLIENT_ID,
      client_secret: DISCORD_CLIENT_SECRET,
      grant_type: "refresh_token",
      refresh_token: entry.refreshToken,
    }),
  });
  const tokenData = await tokenRes.json();
  if (!tokenRes.ok) {
    throw new Error("Impossible de rafraîchir le token Discord: " + JSON.stringify(tokenData));
  }

  entry.accessToken = tokenData.access_token;
  entry.refreshToken = tokenData.refresh_token;
  entry.expiresAt = Date.now() + tokenData.expires_in * 1000;
  return entry;
}

// --- Envoie la métadonnée de rôle lié à Discord pour un viewer donné ---
async function pushMetadata(entry, vipActif) {
  const res = await fetch(
    `https://discord.com/api/v10/users/@me/applications/${DISCORD_APPLICATION_ID}/role-connection`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${entry.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        platform_name: "Twitch VIP",
        metadata: { vip_actif: vipActif ? 1 : 0 },
      }),
    }
  );
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Échec de mise à jour de la métadonnée Discord: ${res.status} ${body}`);
  }
}

// --- Route appelée par Firebot au moment de l'achat du VIP ---
app.post("/grant", requireApiKey, async (req, res) => {
  const twitch = (req.body.twitch || "").trim().toLowerCase();
  if (!twitch) return res.status(400).json({ error: "Champ 'twitch' manquant." });

  const db = readDb();
  const entry = db[twitch];
  if (!entry) {
    return res.status(404).json({
      error: "not_linked",
      message: "Ce viewer n'a pas encore lié son compte Discord.",
    });
  }

  try {
    await ensureFreshToken(entry);
    await pushMetadata(entry, true);
    writeDb(db);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "internal_error", message: err.message });
  }
});

// --- Route appelée par Firebot au moment de l'expiration du VIP ---
app.post("/revoke", requireApiKey, async (req, res) => {
  const twitch = (req.body.twitch || "").trim().toLowerCase();
  if (!twitch) return res.status(400).json({ error: "Champ 'twitch' manquant." });

  const db = readDb();
  const entry = db[twitch];
  if (!entry) {
    // Le viewer n'a jamais lié son compte : rien à retirer, ce n'est pas une erreur.
    return res.json({ ok: true, note: "Viewer non lié, rien à faire." });
  }

  try {
    await ensureFreshToken(entry);
    await pushMetadata(entry, false);
    writeDb(db);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "internal_error", message: err.message });
  }
});

// --- Petite route de vie, pour vérifier que le service tourne ---
app.get("/", (req, res) => {
  res.send("Service de liaison Twitch/Discord opérationnel.");
});

app.listen(PORT, () => {
  console.log(`Service démarré sur le port ${PORT}`);
});
