# PV Monitor — supervision d’un panneau photovoltaïque (IoT + IA)

Tableau de bord temps réel pour un panneau PV : ingestion MQTT d’un ESP32, stockage TimescaleDB, diagnostic par un service ML, détection d’anomalies par résidu, panneau 3D piloté par l’état, journal d’audit des événements critiques et rapports PDF.
<img width="1200" height="1600" alt="image" src="https://github.com/user-attachments/assets/fcd28140-7444-432e-b2b2-e19ec38669a4" />


![Vue en direct](pv-monitor/docs/screenshots/live-short-circuit.png)

## Démarrage rapide

```bash
cp .env.example .env            # puis changer tous les mots de passe
docker compose --profile sim up -d --build
# Interface : http://localhost:8080   API + Swagger : http://localhost:4000/docs
```

Comptes définis dans `.env` (`ADMIN_EMAIL` / `ADMIN_PASSWORD`, `VIEWER_EMAIL` / `VIEWER_PASSWORD`).

Injecter un défaut (le simulateur publie avec le compte MQTT de l’appareil `esp32-01`) :

```bash
docker compose run --rm simulator npx tsx scripts/simulator.ts --url mqtt://mosquitto:1883 --device esp32-01 --noon --fault dust
docker compose run --rm simulator npx tsx scripts/simulator.ts --url mqtt://mosquitto:1883 --device esp32-01 --noon --fault short --fault-after 10
```

Défauts disponibles : `shading`, `dust`, `short`, `overtemp`, `sensor_stuck`, `offline`, `bad_payload`. Options : `--noon` (démarrer à midi solaire), `--speed 600` (une journée en 2,4 min), `--fault-after s`, `--fault-duration s`, `--interval ms`.

### Sans Docker (développement)

PostgreSQL 14+ local (TimescaleDB facultatif), Node 20+, Python 3.11+ :

```bash
npm install
createdb pv && export DATABASE_URL=postgres://postgres@localhost:5432/pv
npm run dev:broker                                   # broker MQTT de développement (aedes) sur :1883
(cd services/ml-stub && pip install -r requirements.txt && uvicorn main:app --port 8000)
npm run dev:backend                                  # API sur :4000 (migrations au démarrage)
npm run dev:frontend                                 # interface sur :5173
npm run simulate -- --noon --fault shading
npm run seed -w @pv/backend -- 3 esp32-01            # 3 jours d’historique pour Analyse et Rapports
```

## Architecture

```mermaid
flowchart LR
  ESP[ESP32<br/>V, I, G, T] -- MQTT QoS 1<br/>pv/site/device/telemetry --> MQ[(Mosquitto<br/>auth + ACL)]
  SIM[Simulateur] -- MQTT --> MQ
  MQ --> ING[Backend Node / Fastify<br/>validation Zod, lots 1 s / 100 msg]
  ING -- HTTP + timeout,<br/>retry, disjoncteur --> ML[Service ML FastAPI<br/>/predict/class /predict/power /forecast]
  ING --> DB[(PostgreSQL + TimescaleDB<br/>hypertable, agrégats 1 min / 1 h / 1 j)]
  ING --> AUD[Journal d’audit<br/>append-only, chaîne de hachage,<br/>tampon fichier si base KO]
  AUD --> DB
  ING -- WebSocket --> UI[Frontend React<br/>3D R3F, ECharts]
  UI -- REST /api/v1 + JWT --> ING
  ING --> PDF[Rapports PDF<br/>PDFKit, cron]
  ING --> NOTIF[Webhook Slack / Discord<br/>limité + escalade]
```

```
apps/backend      API Fastify, ingestion MQTT, audit, alertes, rapports, simulateur, tests
apps/frontend     React + Vite + Tailwind, scène 3D (three.js / R3F), pages
services/ml-stub  Service d’inférence FastAPI utilisant les bundles PV de `pv-ml`
packages/shared   Types, schémas Zod, catalogue des codes d’événements (source unique)
infra             Mosquitto (auth + ACL), nginx
docs              openapi.json, catalogue des événements, exemple de rapport PDF, captures
firmware/esp32    Exemple de firmware ESP32 (payload conforme au contrat)
```

### Modèles PV de `pv-ml`

Le service d’inférence charge maintenant les bundles du panneau 3,5 W issus du projet `pv-ml` : classifieur multiclasse
et régression de puissance attendue. Il reprend le schéma de variables de `pv-ml` sur des fenêtres de 30 secondes
(minimum 80 % de mesures valides, décision à partir de 150 W/m²). Pendant la collecte d’une fenêtre complète, il
renvoie `warming_up` au backend. La prévision reste indisponible tant que le backend ne transmet pas un historique
horaire suffisant.

Les sources, configurations et bundles utilisés par l’image sont copiés dans `services/ml-stub/`. Après avoir réentraîné
les modèles dans `pv-ml`, recopier les bundles correspondants dans `services/ml-stub/models/pvml/`, puis reconstruire
`ml-service`. Ces modèles sont entraînés sur des données simulées : leurs prédictions dans l’interface restent provisoires.

## Contrat MQTT

Préfixe `pv/{siteId}/{deviceId}/` ; l’identifiant MQTT de l’appareil est son `deviceId`.

| Sujet            | QoS            | Sens               | Contenu                                                                                                      |
| ---------------- | -------------- | ------------------ | ------------------------------------------------------------------------------------------------------------ |
| `telemetry`      | 1              | appareil → backend | `{"ts": 1731600000, "v": 18.4, "i": 5.2, "g": 842, "t": 41.3, "p": 95.7, "pressure": 1012.4, "fw": "1.0.3"}` |
| `status`         | 1, retenu, LWT | appareil → backend | `{"online": true}` / `{"online": false}` (message de dernière volonté)                                       |
| `cmd/{commande}` | 1              | backend → appareil | `set_interval` `{"value": 5}`, `reboot`                                                                      |

- `ts` en secondes Unix (les millisecondes sont acceptées), `v` en V, `i` en A, `g` en W/m², `t` en °C (température du module), `pressure` (hPa) facultatif.
- Rejeté et journalisé (`PAYLOAD_REJECTED`, table `rejected_messages`) : JSON invalide, schéma faux, valeur non finie, hors plage physique, doublon (`device + ts`), horodatage antérieur au dernier reçu.
- Le backend recalcule `p = v × i`, le rendement `p / (g × surface)`, l’indice de performance `(p / P_nom) / (g / 1000)` et la puissance corrigée en température (γ = −0,4 %/°C). Le `p` envoyé par l’appareil est ignoré.
- **ACL Mosquitto** (testée, voir « Vérifié ») : un appareil ne peut publier que sur ses propres `telemetry` et `status` et ne lit que ses propres `cmd/#` ; le backend lit tout et n’écrit que des commandes.

## Variables d’environnement

| Variable                                                         | Défaut                                  | Rôle                                                                |
| ---------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------- |
| `DATABASE_URL`                                                   | `postgres://postgres@localhost:5433/pv` | PostgreSQL (TimescaleDB activé s’il est installé)                   |
| `MQTT_URL`, `MQTT_USERNAME`, `MQTT_PASSWORD`                     | `mqtt://localhost:1883`                 | Broker et compte du backend                                         |
| `MQTT_BACKEND_PASSWORD`, `MQTT_DEVICES`                          | —                                       | (Docker) comptes Mosquitto : `esp32-01:secret,esp32-02:secret`      |
| `ML_URL`, `ML_TIMEOUT_MS`                                        | `http://localhost:8000`, `800`          | Service ML et délai par appel                                       |
| `JWT_SECRET`, `JWT_ACCESS_TTL`, `JWT_REFRESH_TTL`                | —, `15m`, `7d`                          | Jetons (rotation du jeton de rafraîchissement à chaque usage)       |
| `ADMIN_EMAIL`/`ADMIN_PASSWORD`, `VIEWER_EMAIL`/`VIEWER_PASSWORD` | —                                       | Comptes créés au premier démarrage                                  |
| `CORS_ORIGIN`                                                    | `http://localhost:5173`                 | Origines autorisées (séparées par des virgules)                     |
| `NOTIFY_WEBHOOK_URL`                                             | vide                                    | Webhook JSON (Slack, Discord, générique) pour les alertes critiques |
| `REPORT_CRON`, `RETENTION_CRON`                                  | `55 23 * * *`, `15 3 * * *`             | Rapport quotidien automatique, rétention et archivage               |
| `DATA_DIR`                                                       | `./data`                                | Rapports PDF, archives du journal, tampon d’audit                   |
| `MODEL_DIR`                                                      | `./services/ml-stub/models`             | Dossier monté dans le service ML                                    |
| `LOG_LEVEL`                                                      | `info`                                  | Niveau pino                                                         |

Les seuils (surtension, surintensité, surchauffe, chute brutale, écart relatif, confiance minimale, hors-ligne, rappel, capteur figé, escalade, puissance nominale, surface) sont en base et modifiables dans **Paramètres** (rôle admin, chaque modification est journalisée avec les valeurs avant/après).

## Journal des événements critiques

Deux couches : logs applicatifs pino (JSON, `correlationId`, secrets masqués) et table `audit_logs` en base, consultable dans l’interface (**Journal & incidents**) et par l’API.

- **Append-only** : un déclencheur refuse `UPDATE`, `DELETE` et `TRUNCATE` ; seule la tâche de rétention peut supprimer, après archivage compressé (`data/archive/*.jsonl.gz`). Chaque ligne porte `prev_hash` / `hash` (SHA-256) : toute modification casse la chaîne.
- **Un incident = une ouverture, des rappels, un rétablissement.** Une condition répétée (1 msg/s de surchauffe) produit un seul `onset`, un `reminder` périodique (`reminder_s`), puis un `recovered` avec la durée. Anti-rebond à l’ouverture et à la fermeture.
- Chaque ouverture stocke le contexte : mesures, prédiction, confiance, version du modèle, seuils en vigueur, état précédent et **la fenêtre des ~60 dernières secondes** de télémétrie, pour rejouer l’incident en 3D.
- **Jamais bloquant, jamais perdu** : file asynchrone ; si la base tombe, les événements vont dans `data/audit-buffer.jsonl` et sont rejoués dans l’ordre à son retour (`AUDIT_REPLAYED`).
- Après un redémarrage, les incidents encore ouverts sont rattachés à leur alerte : pas de doublon.
- Rétention : critique et sécurité 2 ans, info/debug 30 jours.

### Catalogue des codes d’événements

<!-- EVENT_CODES:START -->

| Code                          | Catégorie      | Niveau | Ouvre une alerte | Signification                                    |
| ----------------------------- | -------------- | ------ | ---------------- | ------------------------------------------------ |
| `PV_SHORT_CIRCUIT_DETECTED`   | fault          | fatal  | oui              | Court-circuit détecté                            |
| `PV_PARTIAL_SHADING_DETECTED` | fault          | error  | oui              | Ombrage partiel détecté                          |
| `PV_DUST_DETECTED`            | fault          | warn   | oui              | Encrassement (poussière) détecté                 |
| `RESIDUAL_ANOMALY`            | fault          | error  | oui              | Écart anormal entre puissance mesurée et prédite |
| `LOW_MODEL_CONFIDENCE`        | fault          | warn   | non              | Confiance du modèle sous le minimum              |
| `OVER_VOLTAGE`                | electrical     | error  | oui              | Surtension                                       |
| `OVER_CURRENT`                | electrical     | error  | oui              | Surintensité                                     |
| `OVER_TEMPERATURE`            | electrical     | error  | oui              | Surchauffe du panneau                            |
| `REVERSE_CURRENT`             | electrical     | error  | oui              | Courant inverse                                  |
| `SUDDEN_POWER_DROP`           | electrical     | error  | oui              | Chute brutale de puissance                       |
| `DEVICE_OFFLINE`              | device         | error  | oui              | Appareil hors ligne                              |
| `DEVICE_ONLINE`               | device         | info   | non              | Appareil en ligne                                |
| `DEVICE_REGISTERED`           | device         | info   | non              | Nouvel appareil enregistré                       |
| `FIRMWARE_CHANGED`            | device         | warn   | non              | Version du firmware modifiée                     |
| `CLOCK_DRIFT`                 | device         | warn   | non              | Dérive d'horloge de l'appareil                   |
| `SENSOR_STUCK`                | device         | error  | oui              | Capteur figé (valeurs constantes)                |
| `PAYLOAD_REJECTED`            | data_integrity | warn   | non              | Message MQTT rejeté                              |
| `BATCH_INSERT_FAILED`         | data_integrity | error  | non              | Échec d'insertion par lot                        |
| `TELEMETRY_GAP`               | data_integrity | warn   | non              | Trou dans la série temporelle                    |
| `MQTT_DISCONNECTED`           | system         | error  | non              | Connexion au broker MQTT perdue                  |
| `MQTT_CONNECTED`              | system         | info   | non              | Connexion au broker MQTT établie                 |
| `DB_ERROR`                    | system         | error  | non              | Erreur de base de données                        |
| `AUDIT_REPLAYED`              | system         | warn   | non              | Événements rejoués après une panne de base       |
| `ML_UNAVAILABLE`              | system         | error  | oui              | Service ML indisponible (circuit ouvert)         |
| `JOB_FAILED`                  | system         | error  | non              | Échec d'une tâche planifiée                      |
| `LOGIN_SUCCESS`               | security       | info   | non              | Connexion réussie                                |
| `LOGIN_FAILED`                | security       | warn   | non              | Échec de connexion                               |
| `TOKEN_REFRESH_FAILED`        | security       | warn   | non              | Échec du renouvellement de jeton                 |
| `PERMISSION_DENIED`           | security       | warn   | non              | Accès refusé                                     |
| `THRESHOLDS_CHANGED`          | admin          | info   | non              | Seuils modifiés                                  |
| `USER_CREATED`                | admin          | info   | non              | Utilisateur créé                                 |
| `ALERT_ACKNOWLEDGED`          | admin          | info   | non              | Alerte acquittée                                 |
| `ALERT_RESOLVED`              | admin          | info   | non              | Alerte résolue                                   |
| `REPORT_GENERATED`            | admin          | info   | non              | Rapport généré                                   |
| `REPORT_DOWNLOADED`           | admin          | info   | non              | Rapport téléchargé                               |
| `LOGS_EXPORTED`               | admin          | info   | non              | Journal exporté                                  |
| `DEVICE_COMMAND_SENT`         | admin          | info   | non              | Commande envoyée à l'appareil                    |

<!-- EVENT_CODES:END -->

## API

REST versionnée `/api/v1`, spécification OpenAPI générée : `http://localhost:4000/docs` (Swagger UI) et [`docs/openapi.json`](docs/openapi.json) (importable dans Postman). WebSocket `/ws?token=…` : événements `telemetry`, `prediction`, `alert`, `device_status`, `log` (critiques uniquement). Erreurs au format `{"error": {"code", "message", "details", "request_id"}}`. Limitation de débit, CORS, helmet, validation Zod de toutes les entrées, requêtes SQL paramétrées. Métriques Prometheus sur `/metrics`.

## Contrat du service ML

Le backend transmet au service ML l’identifiant de l’appareil, l’horodatage, la mesure courante et le contexte de télémétrie.
Le service applique les fenêtres/features de 30 secondes de `pv-ml`, le classifieur multiclasse pour l’état (normal,
poussière, ombrage, court-circuit) et la régression pour la puissance saine attendue. Les routes `/predict/class` et
`/predict/power` utilisent leurs bundles respectifs. `/model-info` indique les modèles chargés et leur statut de données.

La prévision horaire du bundle `pv-ml` n’est pas branchée à l’API backend : celui-ci ne transmet pas encore l’historique
horaire requis. Les fichiers d’origine du service ML sont copiés sous `services/ml-stub/pvml/` et ses bundles sous
`services/ml-stub/models/pvml/`. Après réentraînement dans `pv-ml`, recopier les nouveaux bundles et reconstruire
`ml-service`.

Les bundles actuellement intégrés ont été entraînés sur des données simulées. Les prédictions restent provisoires jusqu’à
un entraînement et une validation sur des mesures réelles du panneau.

## Firmware ESP32

Firmware ESP32 (Wi-Fi, NTP, MQTT QoS 1 et LWT) : [`firmware/esp32/pv_node/pv_node.ino`](firmware/esp32/pv_node/pv_node.ino). Il publie V/I/température toutes les secondes; l’irradiance est envoyée à `0` tant qu’aucun capteur étalonné n’est présent. Voir [`docs/firmware_setup.md`](docs/firmware_setup.md) pour les bibliothèques et le calibrage.

## Tests

```bash
npm test          # 35 tests backend + couverture (apps/backend/coverage)
npm run lint && npm run format:check && npm run typecheck && npm run build
```

Les tests prouvent notamment : une ouverture, des rappels limités et un rétablissement par catégorie d’événement (défaut, électrique, appareil, intégrité des données, système) ; aucun événement critique perdu quand la base est indisponible, rejeu dans l’ordre ; refus de `UPDATE` / `DELETE` / `TRUNCATE` sur `audit_logs` et chaîne de hachage valide ; dégradation propre et disjoncteur quand le service ML tombe ; rotation des jetons ; rôles ; rapport PDF ; reprise d’un incident après redémarrage ; MQTT de bout en bout (QoS 1, rejet, LWT) contre un vrai broker.

## Ce qui a été vérifié, et ce qui ne l’a pas été

Vérifié dans l’environnement de développement (sans Docker) :

- Les 35 tests passent sur PostgreSQL 16 (couverture : 85 % des lignes, 81 % des branches ; détail dans `docs/coverage-summary.txt`). Le test MQTT passe contre **Mosquitto 2.0.18** et contre le broker intégré.
- Chaîne complète dans un vrai navigateur (Chrome sans écran, WebGL logiciel) : connexion, KPI en direct, panneau 3D en état normal, poussière et court-circuit, alertes et toasts, acquittement, journal, relecture 3D d’un incident, génération et aperçu PDF, thèmes clair et sombre. Voir `docs/screenshots/`.
- Authentification et ACL Mosquitto avec `infra/mosquitto/mosquitto.conf` et `acl` : connexions anonymes et mauvais mots de passe refusés, usurpation d’un autre appareil bloquée, commandes acheminées.
- `docker compose config` valide ; ESLint, Prettier et TypeScript sans erreur.

**Non vérifié ici** (pas de démon Docker disponible, dépôt TimescaleDB inaccessible) :

- `docker compose up` et la construction des images : à lancer chez vous, la CI le fait (`docker compose build`).
- Les fonctions TimescaleDB (hypertable, agrégats continus, rétention) : écrites pour TimescaleDB 2.17 et appliquées automatiquement quand l’extension est présente, mais **jamais exécutées ici**. Sans TimescaleDB, l’application fonctionne sur PostgreSQL simple (agrégation par `date_bin`, rétention par la tâche planifiée). La CI exécute les tests sur l’image TimescaleDB.
- Le workflow GitHub Actions n’a pas été exécuté.
- Le firmware ESP32 n’a pas été compilé ni testé sur carte.
- Performance « 20 appareils à 1 msg/s » et latence < 500 ms : non mesurées.

## Décisions

- **Fastify** plutôt que NestJS : moins de code pour la même validation, OpenAPI généré, plus léger pour un projet de cette taille.
- **PDFKit** plutôt que Puppeteer : pas de Chromium dans l’image serveur ; les graphiques sont dessinés en vectoriel dans le PDF. Police Fira Sans embarquée (accents, ², →).
- **node-cron** plutôt que BullMQ : une seule instance backend, pas besoin de Redis. Les tâches en échec sont journalisées (`JOB_FAILED`).
- **Migrations SQL maison** (dossier `migrations/` + table `schema_migrations`) plutôt qu’un ORM. Les étapes TimescaleDB s’exécutent hors transaction, comme TimescaleDB l’exige.
- **Le backend tourne avec `tsx`** (TypeScript exécuté directement), pas de compilation séparée.
- **Broker de développement aedes** (`npm run dev:broker`) pour travailler sans Docker ; Mosquitto en production.
- **État affiché** : la classe prédite par le modèle ; « hors ligne » si aucune mesure depuis `offline_after_s` ou message LWT ; « inconnu » si pas de prédiction.
- **Écart relatif** = (P mesurée − P prédite) / max(P prédite, 5 % de P nominale), évalué seulement si G ≥ 50 W/m², pour ne pas déclencher à l’aube.
- **Chute brutale** : ignorée si l’irradiance chute aussi (nuage), un seul événement par minute.
- **Énergie du jour** : intégration de P sur le temps, en plafonnant chaque intervalle à 60 s pour ne pas compter les trous.
- **Disponibilité des données** (rapports) : un intervalle compte comme manquant au-delà de max(seuil hors-ligne, 2 × intervalle médian d’échantillonnage).
- **Métriques du modèle** (rapports) : calculées uniquement sur les échantillons classés « normal » ; pendant un défaut, l’écart est le signal recherché.
- **Relecture 3D** : dans le tiroir de détail du journal, à partir de la télémétrie et des prédictions stockées autour de l’événement.
- **Design** : système généré et vérifié avec le skill ui-ux-pro-max, voir [`design-system/pv-monitor/MASTER.md`](design-system/pv-monitor/MASTER.md).
