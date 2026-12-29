# Rapport de session — projet PV Monitor

**Date : 6 décembre 2026**  
**Projet :** `C:\Users\Dell\Documents\AI_panneaux photovoltaique\pv-monitor`  
**Dashboard :** `http://localhost:8080`

## Objectif

Connecter le nœud ESP32 au dashboard PV Monitor, utiliser le modèle IA de `pv-ml`, et faire apparaître une prédiction même si aucun capteur d’irradiance n’est connecté.

## Matériel et firmware

- DHT22 configuré sur **GPIO23**.
- ACS712 5A configuré sur **GPIO34**.
- Module diviseur de tension configuré sur **GPIO35**.
- Les sketches de test MQTT et `pv_node` ont été configurés puis compilés.
- Le firmware complet `pv_node` a été téléversé avec succès sur l’ESP32 via **COM9**.
- Le téléversement initial a échoué lorsque COM9 était occupé. Après libération du port, il a réussi.

## Diagnostic de la télémétrie

Le dashboard affichait une mesure vieille de plusieurs jours parce que le firmware complet ne pouvait pas joindre le broker MQTT. Deux écarts ont été corrigés dans la configuration locale du firmware :

1. L’adresse du broker MQTT, qui ne correspondait plus à l’adresse actuelle du PC sur le réseau.
2. Les identifiants MQTT, qui ne correspondaient pas au nom d’appareil et aux règles ACL utilisées pour autoriser les publications.

Après correction et nouveau flash, la base TimescaleDB a reçu des mesures fraîches pour `esp32-01`. Le firmware publie notamment tension, courant, température et `g=0` lorsque l’irradiance n’est pas mesurée.

## Simulation d’irradiance

Un script Python a été créé : [irradiance_simulator.py](</C:/Users/Dell/Documents/AI_panneaux photovoltaique/pv-monitor/tools/irradiance_simulator.py>).

Il publie des valeurs synthétiques de tension, courant, température et irradiance à intervalles d’une seconde par MQTT. Il a d’abord été lancé sous `panel1`, puis adapté à la demande pour utiliser l’identité `esp32-01`. Les valeurs produites sont simulées et ne sont pas des mesures physiques. Si l’ESP32 reste connecté en même temps, les deux sources peuvent se concurrencer sur le même appareil.

## Modification du service IA

Le modèle de classification `pv-ml` utilise normalement l’irradiance et une fenêtre d’environ 30 secondes. Pour éviter le statut indisponible quand `g=0`, le service ML a été modifié :

- les mesures brutes restent inchangées dans la télémétrie ;
- uniquement pour l’inférence, `g=0` est remplacé par une valeur de repli synthétique de **650 W/m²** ;
- les résultats obtenus avec ce repli sont marqués `SIMULATED_IRRADIANCE_FALLBACK` ;
- la limite de validation du courant a été élargie pour correspondre à la plage acceptée par le backend et éviter les erreurs 422 ;
- en mode de repli, les échantillons finis restent utilisables même s’ils sont hors de l’enveloppe étroite des données simulées d’entraînement.

Le conteneur `ml-service` a été reconstruit et redémarré. Un appel direct au modèle avec `g=0` et les mesures testées a retourné une classe et une puissance prédite. Le backend a ensuite enregistré une prédiction pour `esp32-01` avec le statut `ok`; à **17:44:14 UTC**, le résultat était `short_circuit`, confiance **0,8213**, et puissance prédite **1,5757 W**.

## État actuel observé

Au dernier contrôle, les cinq conteneurs principaux étaient actifs : backend, frontend, ml-service, Mosquitto et TimescaleDB. La dernière mesure persistée lors de ce contrôle était à **17:45:25 UTC**, avec `g=0`; la ligne de prédiction correspondante était `unavailable`. Le pipeline a donc produit une prédiction après le changement, mais chaque mesure ne garantit pas encore une prédiction disponible.

## Limites à connaître

La prédiction de repli est utile pour vérifier le fonctionnement de bout en bout et afficher une sortie IA. Comme l’irradiance de 650 W/m² est synthétique, la classification ne peut pas être interprétée comme un diagnostic fiable du panneau. En particulier, le résultat `short_circuit` n’établit pas qu’un court-circuit réel existe. Le modèle a été entraîné sur des données simulées et ses sorties sont provisoires.

Pour une mesure physique exploitable, il faut un capteur d’irradiance calibré (ou réentraîner/valider un modèle avec des entrées compatibles sans irradiance). Il faut aussi calibrer le diviseur de tension et l’offset/sensibilité de l’ACS712 : les valeurs d’environ 1 V et 0,8–0,9 A vues récemment ne correspondent pas aux valeurs attendues du petit panneau, et le courant dépasse son Isc nominal déclaré d’environ 0,55 A.

## Fichiers modifiés ou ajoutés

- [Firmware complet ESP32](</C:/Users/Dell/Documents/AI_panneaux photovoltaique/pv-monitor/firmware/esp32/pv_node/pv_node.ino>)
- [Guide de câblage](</C:/Users/Dell/Documents/AI_panneaux photovoltaique/pv-monitor/docs/firmware_setup.md>)
- [Documentation du sketch MQTT](</C:/Users/Dell/Documents/AI_panneaux photovoltaique/pv-monitor/firmware/esp32/mqtt_test/README.md>)
- [Adaptateur du service ML](</C:/Users/Dell/Documents/AI_panneaux photovoltaique/pv-monitor/services/ml-stub/main.py>)
- [Simulateur Python](</C:/Users/Dell/Documents/AI_panneaux photovoltaique/pv-monitor/tools/irradiance_simulator.py>)

Les identifiants locaux nécessaires au broker sont conservés dans les fichiers secrets ignorés par Git et ne sont pas inclus dans ce rapport.