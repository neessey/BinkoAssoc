# Binko & Associés — site web et administration

Next.js 15 · Firebase (Auth, Firestore) · Cloudinary (photos) · hébergement Vercel.

## Architecture de sécurité

| Couche | Protection |
|---|---|
| **Firestore** | `firestore.rules` bloque **tout** accès depuis le navigateur. Toutes les lectures et écritures passent par le serveur (Admin SDK). |
| **Formulaires publics** (contact, visite, dossier) | Actions serveur avec validation zod, limite de fréquence par IP (IP hachée, jamais stockée), champ piège anti-robot, erreurs internes masquées. |
| **Admin** | Firebase Auth avec le rôle `admin` (custom claim). Cookie de session `httpOnly` + `SameSite=Strict`, valable 8 h, vérifié avec contrôle de révocation dans le layout **et** dans chaque action serveur. |
| **Photos** | Cloudinary en envoi **signé** : le serveur ne signe que pour un admin connecté et impose le nom du fichier, le dossier `binko/properties`, les formats image et un redimensionnement. Les photos retirées ou d'un bien supprimé sont effacées de Cloudinary. |
| **HTTP** | CSP stricte, HSTS, anti-clickjacking, nosniff, `noindex` sur l'admin. |
| **Déconnexion / mot de passe** | La déconnexion révoque les sessions. Changer le mot de passe demande l'actuel et déconnecte partout. |

## Mise en place

### 1. Projet Firebase
1. Sur [console.firebase.google.com](https://console.firebase.google.com), créer le projet (le plan gratuit **Spark** suffit).
2. **Authentication** : activer *E-mail/Mot de passe*. Dans *Paramètres*, activer la **protection contre l'énumération des e-mails** et ajouter le domaine du site aux domaines autorisés.
3. **Firestore Database** : créer la base (région `eur3` ou `europe-west1`).
4. **Paramètres du projet** :
   - *Vos applications* : ajouter une application Web et copier la config.
   - *Comptes de service* : générer une clé privée (fichier JSON, **à ne jamais committer**).


### 2. Variables d'environnement
Copier `.env.example` vers `.env.local` et remplir les valeurs. Ajouter les mêmes variables dans Vercel (*Settings > Environment Variables*).

### 3. Déployer les règles de sécurité
```bash
npm install -g firebase-tools
firebase login
firebase use --add
firebase deploy --only firestore:rules,firestore:indexes
```

### 4. Créer le compte admin de l'agence
```bash
npm run create-admin -- contact@binkoassocies.com
```
Un mot de passe temporaire s'affiche une seule fois. La cliente le change dans *Admin > Paramètres > Sécurité*.
Retirer un accès : `npm run create-admin -- email@... --revoke`.

### 5. Lancer en local
```bash
npm install
npm run dev
```

## Application de gestion de l'agence
L'application de gestion (outil interne de l'agence, PHP + MariaDB) fournit via une API
la liste des résidences et de leurs **appartements libres** (JSON). Le site la lit **une fois par jour**
et l'enregistre dans Firestore : les visiteurs ne sollicitent jamais l'application de gestion.

- **Tâche planifiée** : `vercel.json` appelle `/api/cron/gestion` chaque jour à 05:00 (heure d'Abidjan).
  La route n'accepte que l'en-tête `Authorization: Bearer <CRON_SECRET>` envoyé par Vercel.
- **Synchronisation manuelle** : *Admin > Résidences > Synchroniser maintenant*.
- **Correspondance** : chaque appartement devient le bien `gestion-<appart_id>` (type location,
  titre « Appartement N pièces — Résidence », loyer mensuel, commune comme quartier).
- **Ce que l'import met à jour** : titre, adresse, commune, loyer, pièces, disponibilité. Jamais les photos,
  la description ou les détails saisis dans l'admin.
- **Appartement absent de la liste** (occupé) : masqué, rien n'est supprimé. Il réapparaît s'il se libère.
- **Photos** : celles de la résidence (*Admin > Résidences*) servent aux appartements sans photo propre.
- **Garde-fous** : réponse invalide, format inattendu ou liste vide → rien n'est modifié, l'erreur s'affiche
  dans *Admin > Résidences*. HTTPS obligatoire, pas de redirection suivie, délai de 20 s, 5 Mo maximum.
- **Format attendu** :
  ```json
  { "data_residence": [ { "resid_id": "1", "resid_nom": "…", "resid_commune": "…", "resid_adresse": "…",
      "data_appart": [ { "appart_id": "1", "appart_nom": "A1", "appart_nbre_piece": "3", "appart_loyer": "150000" } ] } ] }
  ```

## Collections Firestore
- `properties` : biens (`available`, `featured`, `images[]`, `thumbnail`…). `source` vaut `manuel` (créé dans l'admin) ou `gestion` (importé)
- `residences` : résidences importées de l'application de gestion, complétées dans l'admin (photos, description)
- `_meta/gestion_sync` : état du dernier import
- `contact_messages` : messages (`nouveau` → `lu` → `traité` → `archivé`)
- `visit_requests` : demandes de visite (`en_attente`, `confirmée`, `annulée`)
- `dossiers` : dossiers de candidature (`en_attente`, `en_cours`, `validé`, `refusé`)
- `_rate_limits` : compteurs anti-spam (nettoyage automatique via TTL sur `expireAt`)

## Sauvegardes
Sur le plan gratuit, exporter régulièrement les données avec un script Admin SDK (les exports gérés `gcloud` demandent le plan Blaze). Si le projet passe un jour en Blaze, activer la **restauration à un instant donné (PITR)** et les **sauvegardes planifiées** (Firestore > Reprise après sinistre).

## Cloudinary
1. Créer un compte gratuit sur [cloudinary.com](https://cloudinary.com).
2. Dans *Settings > API Keys*, copier le **Cloud name**, l'**API Key** et l'**API Secret** dans `.env.local` (et dans Vercel).
3. Si tu actives **Strict transformations** (*Settings > Security*), autorise la transformation `f_auto,q_auto,c_limit,w_1920` utilisée pour l'affichage, sinon les photos ne s'afficheront plus.
4. Ne créer **aucun** « upload preset » non signé : tous les envois passent par la signature serveur.
