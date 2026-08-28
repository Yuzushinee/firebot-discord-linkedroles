# Firebot → Discord Linked Roles

Petit service qui relie le VIP temporaire Firebot (acheté par points de chaîne
Twitch) à un rôle Discord "lié" (Linked Role) qui se retire automatiquement à
l'expiration.

## Comment ça marche

1. À l'achat, Firebot envoie au viewer un lien personnalisé :
   `https://TON-SERVICE.onrender.com/verify?twitch=SonPseudo`
2. Le viewer clique une fois, autorise sur Discord, et son compte est lié.
3. Firebot appelle `POST /grant` (avec `{ "twitch": "SonPseudo" }`) pour dire
   "VIP actif" → Discord donne le rôle.
4. À l'expiration (3 mois plus tard), Firebot appelle `POST /revoke` de la
   même façon → Discord retire le rôle automatiquement.

Les routes `/grant` et `/revoke` nécessitent un en-tête `X-Api-Key` avec la
valeur définie dans la variable d'environnement `API_KEY`, pour que seul
Firebot puisse les appeler.

## Variables d'environnement à configurer sur Render

Voir `.env.example` pour la liste complète et où trouver chaque valeur dans
le portail développeur Discord.

## Démarrage local (optionnel, pour tester avant de déployer)

```bash
npm install
cp .env.example .env   # puis remplis les valeurs
npm start
```
