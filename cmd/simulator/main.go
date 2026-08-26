package main

import (
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"time"

	"github.com/gorilla/websocket"
)

var (
	serverURL = flag.String("url", "ws://localhost:8080/stream", "WebSocket server URL")
	duration  = flag.Duration("duration", 10*time.Second, "Duration to simulate")
	audioFile = flag.String("audio", "", "Path to raw mulaw audio file (optional)")
	track     = flag.String("track", "inbound", "Track to send audio on: inbound, outbound, or both")
)

func main() {
	flag.Parse()

	log.Printf("Connecting to %s", *serverURL)

	conn, _, err := websocket.DefaultDialer.Dial(*serverURL, nil)
	if err != nil {
		log.Fatalf("Failed to connect: %v", err)
	}
	defer conn.Close()

	go readResponses(conn)

	sendConnected(conn)
	time.Sleep(50 * time.Millisecond)

	sendStart(conn)
	time.Sleep(50 * time.Millisecond)

	var audioData []byte
	if *audioFile != "" {
		audioData, err = os.ReadFile(*audioFile)
		if err != nil {
			log.Fatalf("Failed to read audio file: %v", err)
		}
		log.Printf("Loaded %d bytes of audio from %s", len(audioData), *audioFile)
	} else {
		audioData = generateSilence(int(duration.Seconds()) * 8000)
		log.Printf("Using %d bytes of generated silence", len(audioData))
	}

	interrupt := make(chan os.Signal, 1)
	signal.Notify(interrupt, os.Interrupt)

	streamAudio(conn, audioData, interrupt)

	sendStop(conn)
	time.Sleep(500 * time.Millisecond)

	log.Println("Simulation complete")
}

func readResponses(conn *websocket.Conn) {
	for {
		_, msg, err := conn.ReadMessage()
		if err != nil {
			if websocket.IsUnexpectedCloseError(err, websocket.CloseGoingAway, websocket.CloseNormalClosure) {
				log.Printf("Read error: %v", err)
			}
			return
		}
		log.Printf("Server response: %s", string(msg))
	}
}

func sendConnected(conn *websocket.Conn) {
	msg := map[string]interface{}{
		"event":    "connected",
		"protocol": "Call",
		"version":  "1.0.0",
	}
	sendJSON(conn, msg)
	log.Println("Sent: connected")
}

func sendStart(conn *websocket.Conn) {
	msg := map[string]interface{}{
		"event":          "start",
		"sequenceNumber": "1",
		"streamSid":      "MZ" + fmt.Sprintf("%d", time.Now().UnixNano()),
		"start": map[string]interface{}{
			"streamSid":  "MZ" + fmt.Sprintf("%d", time.Now().UnixNano()),
			"accountSid": "ACtest123",
			"callSid":    "CAtest123",
			"tracks":     []string{"inbound", "outbound"},
			"mediaFormat": map[string]interface{}{
				"encoding":   "audio/x-mulaw",
				"sampleRate": 8000,
				"channels":   1,
			},
		},
	}
	sendJSON(conn, msg)
	log.Println("Sent: start")
}

func sendStop(conn *websocket.Conn) {
	msg := map[string]interface{}{
		"event":          "stop",
		"sequenceNumber": "9999",
		"streamSid":      "MZtest",
		"stop": map[string]interface{}{
			"accountSid": "ACtest123",
			"callSid":    "CAtest123",
		},
	}
	sendJSON(conn, msg)
	log.Println("Sent: stop")
}

func streamAudio(conn *websocket.Conn, audioData []byte, interrupt chan os.Signal) {
	chunkSize := 160 // 20ms at 8kHz
	seq := 2
	timestamp := 0

	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()

	offset := 0

	var tracks []string
	switch *track {
	case "both":
		tracks = []string{"inbound", "outbound"}
	case "outbound":
		tracks = []string{"outbound"}
	default:
		tracks = []string{"inbound"}
	}
	trackIdx := 0

	log.Printf("Streaming audio on track(s): %v", tracks)

	for {
		select {
		case <-interrupt:
			log.Println("Interrupted")
			return
		case <-ticker.C:
			if offset >= len(audioData) {
				log.Println("Audio stream complete")
				return
			}

			end := offset + chunkSize
			if end > len(audioData) {
				end = len(audioData)
			}
			chunk := audioData[offset:end]
			offset = end

			currentTrack := tracks[trackIdx%len(tracks)]
			trackIdx++

			msg := map[string]interface{}{
				"event":          "media",
				"sequenceNumber": fmt.Sprintf("%d", seq),
				"streamSid":      "MZtest",
				"media": map[string]interface{}{
					"track":     currentTrack,
					"chunk":     fmt.Sprintf("%d", seq-1),
					"timestamp": fmt.Sprintf("%d", timestamp),
					"payload":   base64.StdEncoding.EncodeToString(chunk),
				},
			}
			sendJSON(conn, msg)

			seq++
			timestamp += 20

			if seq%50 == 0 {
				log.Printf("Sent %d chunks, %d ms of audio", seq-2, timestamp)
			}
		}
	}
}

func generateSilence(samples int) []byte {
	silence := make([]byte, samples)
	for i := range silence {
		silence[i] = 0xFF // mulaw silence
	}
	return silence
}

func sendJSON(conn *websocket.Conn, v interface{}) {
	data, err := json.Marshal(v)
	if err != nil {
		log.Printf("Failed to marshal JSON: %v", err)
		return
	}
	if err := conn.WriteMessage(websocket.TextMessage, data); err != nil {
		log.Printf("Failed to send message: %v", err)
	}
}
