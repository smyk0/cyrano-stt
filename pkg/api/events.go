package api

import "time"

type Speaker string

const (
	SpeakerInbound  Speaker = "inbound"  // Counterparty
	SpeakerOutbound Speaker = "outbound" // User
)

type TranscriptEvent struct {
	SessionID  string    `json:"session_id"`
	Speaker    Speaker   `json:"speaker"`
	Text       string    `json:"text"`
	IsFinal    bool      `json:"is_final"`
	Confidence float64   `json:"confidence"`
	Timestamp  time.Time `json:"timestamp"`
	ReceivedAt time.Time `json:"received_at"`
	LatencyMs  int64     `json:"latency_ms"`
}
