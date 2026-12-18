<template>
  <div class="scale-page">
    <h1>Balance</h1>
    <p>Reliez une balance RS-232 à SmartEat pour les ventes au poids.</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <button v-if="!draft && error" @click="load">Réessayer</button>
    <div v-if="draft" class="panels">
      <form @submit.prevent="save">
        <h2>Connexion série</h2>
        <label class="toggle"><input v-model="draft.enabled" type="checkbox" /> Activer la balance</label>
        <label for="protocol">Protocole</label>
        <select id="protocol" v-model="draft.protocol" @change="selectProtocol">
          <option value="dialog06">Precia DPCR · Dialog 06</option>
          <option value="ascii">ASCII · Envoi continu</option>
        </select>
        <p v-if="draft.protocol === 'dialog06'">Une lecture à l’ouverture de la pesée dans SmartEat. Aucune interrogation entre les pesées.</p>
        <label for="port">Port COM</label>
        <div class="row">
          <select id="port" v-model="draft.path" :required="draft.enabled">
            <option value="">Sélectionner un port</option>
            <option v-if="draft.path && !ports.some(p => p.path === draft.path)" :value="draft.path">
              {{ draft.path }} · absent
            </option>
            <option v-for="port in ports" :key="port.path" :value="port.path" :disabled="!!port.usedBy">
              {{ port.path }} {{ port.usedBy ? '· réservé (' + port.usedBy + ')' : port.manufacturer }}
            </option>
          </select>
          <button type="button" @click="refreshPorts" :disabled="busy">Actualiser</button>
        </div>
        <label for="baud">Débit (bauds)</label>
        <select id="baud" v-model.number="draft.baudRate">
          <option v-for="rate in rates" :key="rate" :value="rate">{{ rate }}</option>
        </select>
        <p>8 bits de données, sans parité, 1 bit d’arrêt (8N1).</p>
        <button class="primary" :disabled="busy || (draft.enabled && (!draft.path || ports.some(p => p.path === draft.path && p.usedBy)))">
          {{ draft.enabled && draft.protocol !== "dialog06" ? "Enregistrer et tester" : "Enregistrer" }}
        </button>
      </form>

      <section>
        <h2>{{ saved.protocol === 'dialog06' ? 'Test de pesée' : 'Test en direct' }}</h2>
        <p v-if="saved?.enabled">{{ saved.protocol === 'dialog06' ? 'Dialog 06' : 'ASCII' }} · {{ saved.path }} · {{ saved.baudRate }} bauds</p>
        <div class="measure" :class="{ stable: diagnostic?.reading?.stable }">
          <strong>{{ diagnostic?.reading ? diagnostic.reading.weightGrams + ' g' : '—' }}</strong>
          <span v-if="diagnostic?.reading && saved.protocol === 'dialog06' && !diagnostic.reading.stable">Sous le minimum de 40 g</span>
          <span v-else-if="diagnostic?.reading">{{ diagnostic.reading.stable ? 'Stable' : 'Instable' }}</span>
          <span v-else role="status">{{ diagnostic?.message || 'Lecture de l’état…' }}</span>
        </div>
        <template v-if="saved.protocol === 'dialog06'">
          <p>Posez le produit, attendez que le poids se stabilise puis lancez une lecture. La mesure reste affichée pendant 6 secondes.</p>
          <button v-if="saved.enabled" type="button" class="primary" :disabled="busy || diagnostic?.pending || !diagnostic?.portOpen" @click="measure">Lire le poids</button>
        </template>
        <p v-else>Posez un article sur la balance. Si elle reste silencieuse, vérifiez le mode d’envoi continu ou utilisez sa touche d’impression.</p>
        <details>
          <summary>Données série locales</summary>
          <p v-if="saved.protocol === 'dialog06'">128 derniers octets reçus. Demande de pesée <code>04 05</code>, réponse attendue <code>02 30 32</code> (début de trame).</p>
          <p v-else>128 derniers octets. Format texte attendu avec fin de ligne CR ou LF, par exemple <code>ST,GS,+ 0.350kg</code>.</p>
          <template v-if="diagnostic?.rawHex">
            <b>Texte</b><code class="raw">{{ diagnostic.rawText }}</code>
            <b>Hexadécimal</b><code class="raw">{{ diagnostic.rawHex }}</code>
          </template>
          <p v-else>Aucun octet reçu.</p>
        </details>
      </section>

      <section class="pair">
        <h2>Appairage avec SmartEat</h2>
        <p v-if="!saved?.enabled">Activez la balance pour obtenir sa clé d’appairage.</p>
        <template v-else>
          <p>Dans SmartEat, saisissez <code>127.0.0.1</code> sur ce PC<span v-if="lanIp"> ou <code>{{ lanIp }}</code> depuis une autre caisse du réseau local</span>. Recopiez la clé et gardez-la confidentielle.</p>
          <p v-if="publicPort !== 8989" class="error">SmartEat utilise le port 8989. Le service écoute actuellement sur le port {{ publicPort }}.</p>
          <div class="row">
            <button type="button" @click="key ? hideKey() : showKey()" :disabled="busy">
              {{ key ? 'Masquer la clé' : 'Afficher la clé' }}
            </button>
            <button type="button" @click="showKey(true)" :disabled="busy">Renouveler la clé</button>
          </div>
          <code v-if="key" class="raw secret">{{ key }}</code>
        </template>
      </section>
    </div>
  </div>
</template>

<script setup>
import { onMounted, onBeforeUnmount, ref } from "vue";
const { ipcRenderer } = window.require("electron");
const draft = ref(null);
const saved = ref(null);
const rates = ref([]);
const ports = ref([]);
const busy = ref(false);
const error = ref("");
const key = ref("");
const publicPort = ref(8989);
const lanIp = ref("");
const diagnostic = ref(null);
let timer;
let hideTimer;
let disposed = false;
let revision = 0;

async function run(action) {
  busy.value = true;
  error.value = "";
  try { await action(); }
  catch (e) { error.value = e.message?.replace(/^.*?Error: /, "") || "Service indisponible."; }
  finally { busy.value = false; }
}

function hideKey() {
  key.value = "";
  clearTimeout(hideTimer);
}
function showKey(rotate = false) {
  if (rotate && !window.confirm("Déconnecter toutes les caisses et remplacer la clé actuelle ?")) return;
  run(async () => {
    hideKey();
    const value = await ipcRenderer.invoke(rotate ? "scale:rotate-key" : "scale:key");
    if (disposed || document.hidden) return;
    key.value = value;
    hideTimer = setTimeout(hideKey, 30000);
  });
}

async function poll(current) {
  let result;
  try { result = await ipcRenderer.invoke("scale:diagnostic"); }
  catch { result = { message: "Service indisponible." }; }
  if (disposed || current !== revision) return;
  diagnostic.value = result;
  if (saved.value?.enabled) timer = setTimeout(() => poll(current), result.pending ? 60 : 600);
}
function update(config) {
  clearTimeout(timer);
  diagnostic.value = null;
  saved.value = config;
  draft.value = { ...config };
  poll(++revision);
}
function measure() {
  run(async () => {
    const current = ++revision;
    clearTimeout(timer);
    try {
      diagnostic.value = await ipcRenderer.invoke("scale:measure");
    } finally {
      if (!disposed && current === revision) timer = setTimeout(() => poll(current), 60);
    }
  });
}
function selectProtocol() {
  if (draft.value.protocol === "dialog06") {
    draft.value.path = "COM2";
    draft.value.baudRate = 9600;
  }
}
function save() {
  run(async () => {
    hideKey();
    update(await ipcRenderer.invoke("scale:save", { ...draft.value }));
  });
}
function refreshPorts() {
  return run(async () => { ports.value = await ipcRenderer.invoke("scale:ports"); });
}
async function load() {
  await run(async () => {
    const { baudRates, ...config } = await ipcRenderer.invoke("scale:config");
    rates.value = baudRates;
    const target = await ipcRenderer.invoke("get-target-config");
    publicPort.value = target.targetPort;
    lanIp.value = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(target.targetIp) ? target.targetIp : "";
    update(config);
  });
  if (draft.value) await refreshPorts();
}
onMounted(() => {
  document.addEventListener("visibilitychange", hideKey);
  load();
});
onBeforeUnmount(() => {
  disposed = true;
  clearTimeout(timer);
  hideKey();
  document.removeEventListener("visibilitychange", hideKey);
});
</script>

<style scoped>
.scale-page { width: min(1050px, 100%); margin: auto; padding: 24px; color: #172033; }
h1, h2, label, button { font-weight: 600; }
h1 { font-size: 28px; }
h2 { font-size: 18px; }
p, summary { font-size: 14px; color: #48566c; margin: 6px 0 16px; }
.panels { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(315px, 100%), 1fr)); gap: 16px; }
section, form { min-width: 0; border: 1px solid #d5dce5; border-radius: 12px; padding: 20px; }
.pair { grid-column: 1 / -1; }
label { display: block; font-size: 14px; margin: 16px 0 6px; }
.row, .toggle { display: flex; align-items: center; gap: 8px; }
.pair .row { flex-wrap: wrap; }
select, button { border: 1px solid #c5cfdc; border-radius: 7px; padding: 9px 12px; font-size: 14px; }
select { width: 100%; min-width: 0; background: white; }
button, summary { cursor: pointer; }
button:hover { background: #eaf1f8; }
button.primary { background: #155eb7; color: white; border-color: transparent; }
button:disabled { opacity: .6; cursor: default; }
.error { color: #9c2b21; }
.measure { display: grid; gap: 6px; margin: 16px 0; padding: 14px; background: #f1f5f9; border-radius: 8px; font-size: 14px; }
.measure strong { font-size: 32px; font-variant-numeric: tabular-nums; }
.stable { color: #076241; background: #e5f7ef; }
.raw { display: block; margin-top: 8px; padding: 10px; white-space: pre-wrap; overflow-wrap: anywhere; background: #f1f5f9; }
.secret { user-select: all; }
@media (max-width: 760px) { .scale-page { padding: 16px; } }
</style>
