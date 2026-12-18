// Checkout-Dialog 06 (Bizerba), records 02, 08, 09 and 11.
// One request at a time. Never send pricing, tare or a fabricated POS check.
const WEIGHT = Buffer.from([0x04, 0x05]);
const STATUS = Buffer.from([0x04, 0x02, 0x30, 0x38, 0x03]);
const RESPONSE_MS = 1200;

const reasons = {
  "00": "En attente d’une nouvelle pesée.",
  "01": "Erreur de la balance.",
  "02": "Vérifiez la parité et le format série.",
  "10": "Commande non reconnue par la balance.",
  "11": "La balance demande un prix unitaire valide.",
  "12": "Tare invalide.",
  "13": "Texte invalide.",
  "20": "Poids instable. Attendez la stabilisation.",
  "21": "Retirez puis reposez le produit.",
  "22": "Calcul du prix en cours.",
  "30": "Poids inférieur au minimum.",
  "31": "Poids négatif. Vérifiez le zéro.",
  "32": "Surcharge. Retirez le produit.",
};

function createDialog06({ port, accept, invalidate, failed }) {
  let timer;
  let pending;
  let frame = "";
  let stopped = false;

  function request(command) {
    if (stopped) return;
    pending = command;
    frame = "";
    let writing = true;
    timer = setTimeout(() => {
      if (writing) return failed();
      finish("Pas de réponse Dialog 06. Vérifiez le port et le câble de la balance.");
    }, RESPONSE_MS);
    try {
      port.write(command, error => {
        writing = false;
        if (error && !stopped) failed();
      });
    } catch {
      failed();
    }
  }

  function finish(message, flags) {
    clearTimeout(timer);
    pending = null;
    if (message) invalidate(message, flags);
  }

  function receive(chunk) {
    if (!pending || stopped || !chunk.length) return;
    const invalid = "Trame Dialog 06 invalide ou poids hors plage (0 à 15 kg).";
    if (frame.length + chunk.length > 32) return finish(invalid);
    frame += chunk.toString("latin1");
    if (frame === "\x15") {
      if (pending === STATUS) return finish("Demande de statut refusée par la balance.");
      clearTimeout(timer);
      invalidate("Lecture du statut de la balance…", { pending: true });
      return request(STATUS);
    }
    if (!frame.startsWith("\x02")) return finish(invalid);
    if (!frame.includes("\x03")) return;
    if (/^\x0211\x1b(?:[01]|2[0-9A-Fa-f]{2})\x03$/.test(frame)) {
      return finish("Contrôle de caisse Dialog 06 demandé. Vérifiez l’interface avec le fabricant.");
    }
    if (pending === STATUS) {
      const state = /^\x0209\x1b([0-9]{2})\x03$/.exec(frame);
      return finish(state ? reasons[state[1]] || "Statut Dialog 06 inconnu." : invalid, { moving: state?.[1] === "20" });
    }
    // Unit 3 (kg), five weight digits with three decimal places on the DPCR.
    // A valid record 02 indicates equilibrium. Ignore both price fields.
    const value = /^\x0202\x1b3\x1b([0-9]{5})\x1b[0-9]{5,6}\x1b[0-9]{6}\x03$/.exec(frame);
    if (!value || Number(value[1]) > 15000) return finish(invalid);
    const weightGrams = Number(value[1]);
    finish();
    // DPCR 6/15 kg: show the residual weight locally but block sales below 40 g.
    accept({ weightGrams, stable: weightGrams === 0 || weightGrams >= 40 });
  }

  return {
    get busy() { return Boolean(pending); },
    measure() { request(WEIGHT); },
    receive,
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

module.exports = { createDialog06 };
