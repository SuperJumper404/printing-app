# Balance RS-232 dans SmartPrint

## Préparer Windows

Sur un poste de construction Windows x64, utiliser Node.js officiel signé 22.13.1. Dans le dossier `printing-app`, exécuter les commandes suivantes pour créer un installateur local sans publication.

```powershell
npm.cmd install
npm.cmd run verify
npm.cmd run release:win
```

L’installateur NSIS se trouve dans `dist6/`. Il met à jour le service Windows et son interface Electron. Le service embarque `ws` dans `agent.cjs` et charge `serialport` depuis ses propres dépendances natives. Une simple mise à jour du site SmartEat ne met pas à jour le service.

## Configurer et tester

1. Repérer le port de la balance dans le Gestionnaire de périphériques Windows, sous **Ports (COM et LPT)**. Vérifier le pilote de l’adaptateur et le câble RS-232.
2. Ouvrir **SmartPrint → Balance** et cocher **Activer la balance**. Pour la DPCR 6/15 kg, sélectionner **Precia DPCR · Dialog 06**. Vérifier le port proposé **COM2**, à **9 600 bauds, 8N1**. Le port reste modifiable. Une imprimante ou un TPE actif sur ce port bloque la sauvegarde. Les installations existantes conservent la lecture passive tant que le profil Dialog 06 n’a pas été choisi et enregistré.
3. En Dialog 06, choisir **Enregistrer** puis **Lire le poids** pour chaque essai. En ASCII, choisir **Enregistrer et tester**. Vérifier le zéro, la tare et plusieurs masses connues en comparant l’écran de la balance au résultat. Vérifier aussi l’état instable et le retrait du poids.
4. Cliquer sur **Afficher la clé**. Dans **Balance RS232** de SmartEat, associer ce navigateur avec l’adresse `127.0.0.1` sur le même PC, ou l’adresse IPv4 privée du PC SmartPrint sur le réseau local de confiance. Coller la clé et tester. Autoriser l’accès au réseau local si le navigateur le demande.
5. Débrancher la balance pendant le test. La mesure doit disparaître. Au rebranchement, une nouvelle trame est nécessaire. Fermer puis rouvrir l’interface et vérifier que le port et le débit ont été enregistrés. La configuration et la clé sont conservées par le service Windows. Le dernier poids et les trames brutes restent en mémoire uniquement.

**Renouveler la clé** coupe les connexions existantes. Réassocier chaque navigateur avec la nouvelle clé. Ne pas partager le fichier de configuration ni la clé dans un diagnostic.

## Format et diagnostic

### Precia DPCR · Dialog 06

Poser le produit et attendre la stabilisation avant de le sélectionner dans SmartEat. La première demande part dès l’authentification. Une mesure reste valable 6 secondes. Chaque nouvelle demande annule la précédente et seul le navigateur qui demande le poids le reçoit. **Repeser** lance une nouvelle lecture. **Lire le poids** lance un test local sans transmettre la mesure aux paniers ouverts.

Dans SmartEat, avec un serveur compatible, un poids stable positif ou un statut de mouvement (20) déclenche un suivi pendant au maximum 6 secondes à partir de la demande initiale. SmartEat attend 450 ms après chaque réponse avant de relire. Le suivi cesse au premier zéro, sous le seuil de 40 g, en cas d’erreur ou à la fermeture de la fenêtre. La balance peut biper pendant ces lectures. Après un ajout au panier, la connexion peut rester ouverte 6 secondes pour le produit suivant sans conserver son poids.

Le service ne transmet aucune requête série au repos, même si la page de diagnostic reste ouverte. Il attend au maximum 1,2 s par réponse. Après un refus, il demande le statut une seule fois. Une déconnexion relance l’ouverture du port après 3 s sans redemander le poids.

Le service envoie `04 05` et attend une trame 02 complète, unité 3 (kg), poids sur cinq chiffres. Pour cette DPCR, `00336` est interprété comme 336 g. Une trame 02 valide indique un poids stabilisé. De 1 à 39 g, le poids reste visible mais inutilisable pour une vente. Le zéro est affiché et les poids supérieurs à 15 kg sont rejetés. Les deux champs de prix ne servent pas à la vente. Contrôler le zéro et des masses connues sur le matériel avant toute utilisation en caisse.

Après un refus `15` (NAK), la demande `04 02 30 38 03` permet de lire le statut 09. La trame 11 signale un contrôle de caisse qui nécessite l’interface du fabricant. Aucune commande de prix, de tare, de remise à zéro ou de validation du contrôle n’est envoyée. La lecture couvre les trames de pesée communes à Dialog 02 et 06. Voir la [description Checkout-Dialog 06](https://www.sbzsystems.com/download/pdf/Check-D-06-eng.pdf), pages 2 à 8.

### ASCII · Envoi continu

Ce profil est passif. Il n’envoie aucune commande à la balance. Le format pris en charge est une ligne ASCII terminée par CR, LF ou CRLF, de 64 caractères au maximum. Le premier champ indique la stabilité (`ST` ou `US`), le deuxième le poids brut ou net (`GS` ou `NT`). Le troisième indique le poids positif ou nul avec son unité. Les kilogrammes acceptent un point et jusqu’à trois décimales. Les grammes sont entiers. La limite est de 15 000 g.

| Exemple | Résultat |
| --- | --- |
| `ST,GS,+ 0.350kg` | 350 g stables, poids brut |
| `US,GS,+ 0.350kg` | 350 g instables |
| `ST,NT,+ 250g` | 250 g stables, poids net |

Dans **Données série locales**, consulter les 128 derniers octets en texte et en hexadécimal.

- **Aucun octet** — vérifier le port, le câblage, le débit et le mode de transmission. Activer l’envoi continu si disponible ou essayer la touche d’impression de la balance. Un protocole sur interrogation nécessite sa documentation constructeur.
- **Trame inconnue** — relever le modèle exact, le débit, les octets reçus à zéro et avec une masse connue, puis pendant la stabilisation. Vérifier les unités et la fin de ligne avant d’adapter le décodeur.
- **Mesure périmée** — après trois secondes sans mesure valide, le service invalide le poids. Une erreur série déclenche une nouvelle tentative de connexion après trois secondes.

## Liaison SmartEat

Le service écoute sur `ws://<adresse>:8989/ws` quand la balance est active. Chaque abonnement à `balance-1` doit répondre au défi du serveur sous cinq secondes. Le client et le serveur utilisent HMAC-SHA256 avec la clé de 64 caractères encodée en UTF-8. La preuve porte sur `nonce:clientNonce`. Chaque nouvelle pesée porte une signature sur `nonce:clientNonce:seq:weightGrams:stable`, avec un compteur croissant par abonnement et une stabilité codée 1 ou 0. Le poids précédent n’est jamais renvoyé à l’abonnement.

Les clients acceptant les pesées ponctuelles indiquent `capture: true` à l’abonnement. Pour ces clients, une mesure Dialog 06 inclut `capture: true` et ajoute `:capture` aux champs signés. Les mesures en continu et les anciens clients gardent leur fenêtre de 2,5 secondes et leur signature d’origine.

Si le défi annonce `reweigh: true`, le client peut envoyer `scale.reweigh` sur la même connexion avec un nouveau nonce client. La preuve et la signature utilisent alors le préfixe `nonce:clientNonce:tour`. Le premier renouvellement porte le numéro 1 et le compteur augmente à chaque renouvellement. Le compteur de mesures repart à 1. Un ancien serveur nécessite une nouvelle connexion.

La liaison WebSocket locale est signée et non chiffrée. Restreindre le port au réseau local de confiance, sans redirection depuis Internet. L’interface de contrôle du service reste distincte et locale. Certains navigateurs ou politiques réseau peuvent bloquer une liaison WebSocket locale depuis un site HTTPS.
