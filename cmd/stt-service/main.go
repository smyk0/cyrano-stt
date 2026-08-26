package main

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/cyrano/stt-service/config"
	"github.com/cyrano/stt-service/internal/stt"
	"github.com/cyrano/stt-service/internal/stt/deepgram"
	"github.com/cyrano/stt-service/internal/transcript"
	"github.com/cyrano/stt-service/internal/twilio"
	"github.com/cyrano/stt-service/pkg/api"
)

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{
		Level: slog.LevelInfo,
	}))

	cfg := config.Default()

	apiKey := os.Getenv("DEEPGRAM_API_KEY")
	if apiKey == "" {
		logger.Error("DEEPGRAM_API_KEY environment variable required")
		os.Exit(1)
	}
	cfg.STT.APIKey = apiKey

	if port := os.Getenv("PORT"); port != "" {
		fmt.Sscanf(port, "%d", &cfg.Server.Port)
	}

	handler := twilio.NewHandler(
		logger,
		func(session *twilio.Session) {
			handleSession(session, cfg, logger)
		},
		func(session *twilio.Session) {
			logger.Info("session ended",
				"stream_sid", session.StreamSid,
				"duration", time.Since(session.StartedAt),
			)
		},
	)

	mux := http.NewServeMux()
	mux.Handle("/stream", handler)
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		w.Write([]byte("ok"))
	})

	server := &http.Server{
		Addr:         fmt.Sprintf(":%d", cfg.Server.Port),
		Handler:      mux,
		ReadTimeout:  cfg.Server.ReadTimeout,
		WriteTimeout: cfg.Server.WriteTimeout,
	}

	go func() {
		logger.Info("starting server", "port", cfg.Server.Port)
		if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			logger.Error("server error", "error", err)
			os.Exit(1)
		}
	}()

	quit := make(chan os.Signal, 1)
	signal.Notify(quit, syscall.SIGINT, syscall.SIGTERM)
	<-quit

	logger.Info("shutting down server")
	ctx, cancel := context.WithTimeout(context.Background(), cfg.Server.ShutdownTimeout)
	defer cancel()

	if err := server.Shutdown(ctx); err != nil {
		logger.Error("server shutdown error", "error", err)
	}
}

func handleSession(session *twilio.Session, cfg config.Config, logger *slog.Logger) {
	ctx := context.Background()

	inboundClient := deepgram.NewClient(cfg.STT.APIKey, cfg.STT.Model, logger.With("track", "inbound"))
	outboundClient := deepgram.NewClient(cfg.STT.APIKey, cfg.STT.Model, logger.With("track", "outbound"))

	opts := stt.ConnectOptions{
		SampleRate:    8000,
		Encoding:      "mulaw",
		Language:      cfg.STT.Language,
		Interims:      cfg.STT.EnableInterims,
		Punctuation:   cfg.STT.EnablePunctuation,
		Keywords:      cfg.STT.Keywords,
		EndpointingMs: cfg.STT.EndpointingMs,
	}

	if err := inboundClient.Connect(ctx, opts); err != nil {
		logger.Error("failed to connect inbound stt", "error", err)
		return
	}

	if err := outboundClient.Connect(ctx, opts); err != nil {
		logger.Error("failed to connect outbound stt", "error", err)
		inboundClient.Close()
		return
	}

	stream := transcript.NewStream(session.StreamSid, inboundClient, outboundClient, logger)

	vadSub := stream.Subscribe("vad", false)
	llmSub := stream.Subscribe("llm", true)
	dashSub := stream.Subscribe("dashboard", false)

	go logEvents("vad", vadSub.Events, logger)
	go logEvents("llm", llmSub.Events, logger)
	go logEvents("dashboard", dashSub.Events, logger)

	stream.Start(session)

	<-session.Done()
	stream.Close()
}

func logEvents(name string, events <-chan api.TranscriptEvent, logger *slog.Logger) {
	for event := range events {
		logger.Info("transcript event",
			"subscriber", name,
			"speaker", event.Speaker,
			"text", event.Text,
			"is_final", event.IsFinal,
			"latency_ms", event.LatencyMs,
		)
	}
}
