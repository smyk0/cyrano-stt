package twilio

import (
	"testing"
)

func TestParseMessage_Connected(t *testing.T) {
	data := []byte(`{"event":"connected","protocol":"Call","version":"1.0.0"}`)
	msg, err := ParseMessage(data)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if msg.Event != EventConnected {
		t.Errorf("expected event %q, got %q", EventConnected, msg.Event)
	}
}

func TestParseMessage_Start(t *testing.T) {
	data := []byte(`{
		"event": "start",
		"sequenceNumber": "1",
		"start": {
			"streamSid": "MZ1234",
			"accountSid": "AC1234",
			"callSid": "CA1234",
			"tracks": ["inbound", "outbound"],
			"mediaFormat": {
				"encoding": "audio/x-mulaw",
				"sampleRate": 8000,
				"channels": 1
			}
		},
		"streamSid": "MZ1234"
	}`)

	msg, err := ParseMessage(data)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if msg.Event != EventStart {
		t.Errorf("expected event %q, got %q", EventStart, msg.Event)
	}
	if msg.Start == nil {
		t.Fatal("expected start payload")
	}
	if msg.Start.StreamSid != "MZ1234" {
		t.Errorf("expected streamSid %q, got %q", "MZ1234", msg.Start.StreamSid)
	}
	if msg.Start.MediaFormat.SampleRate != 8000 {
		t.Errorf("expected sampleRate 8000, got %d", msg.Start.MediaFormat.SampleRate)
	}
}

func TestParseMessage_Media(t *testing.T) {
	data := []byte(`{
		"event": "media",
		"sequenceNumber": "5",
		"media": {
			"track": "inbound",
			"chunk": "4",
			"timestamp": "100",
			"payload": "SGVsbG8gV29ybGQ="
		},
		"streamSid": "MZ1234"
	}`)

	msg, err := ParseMessage(data)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if msg.Event != EventMedia {
		t.Errorf("expected event %q, got %q", EventMedia, msg.Event)
	}
	if msg.Media == nil {
		t.Fatal("expected media payload")
	}
	if msg.Media.Track != "inbound" {
		t.Errorf("expected track %q, got %q", "inbound", msg.Media.Track)
	}

	audio, err := msg.Media.DecodeAudio()
	if err != nil {
		t.Fatalf("failed to decode audio: %v", err)
	}
	if string(audio) != "Hello World" {
		t.Errorf("expected decoded audio %q, got %q", "Hello World", string(audio))
	}
}

func TestParseMessage_Stop(t *testing.T) {
	data := []byte(`{
		"event": "stop",
		"sequenceNumber": "100",
		"stop": {
			"accountSid": "AC1234",
			"callSid": "CA1234"
		},
		"streamSid": "MZ1234"
	}`)

	msg, err := ParseMessage(data)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if msg.Event != EventStop {
		t.Errorf("expected event %q, got %q", EventStop, msg.Event)
	}
}

func TestParseMessage_InvalidJSON(t *testing.T) {
	data := []byte(`{invalid`)
	_, err := ParseMessage(data)
	if err == nil {
		t.Error("expected error for invalid JSON")
	}
}
