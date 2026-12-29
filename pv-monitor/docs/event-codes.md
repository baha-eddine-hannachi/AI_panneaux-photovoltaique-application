# Catalogue des codes d'événements

Généré depuis `packages/shared/src/index.ts` (`npm run docs -w @pv/backend`).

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
