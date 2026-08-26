package stt

import (
	"context"
	"time"
)

type TranscriptResult struct {
	Text       string
	IsFinal    bool
	Confidence float64
	StartTime  time.Duration
	EndTime    time.Duration
}

type ConnectOptions struct {
	SampleRate    int
	Encoding      string
	Language      string
	Interims      bool
	Punctuation   bool
	Keywords      []string // e.g., ["cyrano:5", "twilio:3"]
	EndpointingMs int      // ms of silence before finalizing (default 10ms is too aggressive)
}

type Provider interface {
	Connect(ctx context.Context, opts ConnectOptions) error
	SendAudio(data []byte) error
	Results() <-chan TranscriptResult
	Finalize()
	Close() error
}
