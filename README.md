# Flunkerrunde

Digitale Antwortzettel für einen Bluff-Spieleabend: per QR-Code beitreten, Antwort tippen, vorlesen, auflösen.

- Reine statische Webseite, kein eigener Server, kein Konto, keine Kosten. Die Seite kann z. B. auf GitHub Pages liegen.
- Die Handys tauschen sich über zwei kostenlose öffentliche MQTT-Vermittler aus (`config.js`). Einer davon reicht. Es gibt keine Garantie, dass sie dauerhaft laufen.
- Alle Nachrichten sind mit dem Runden-Code verschlüsselt und verfallen nach zwei Tagen.
- `demo.html` zeigt mehrere Handys auf einer Seite, ganz ohne Verbindung nach außen.

`vendor/`: MQTT.js (MIT), qrcode-generator (MIT), Josefin Sans und Figtree (SIL OFL).
