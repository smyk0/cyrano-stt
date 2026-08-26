package transcript

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/cyrano/stt-service/internal/stt"
	"github.com/cyrano/stt-service/internal/twilio"
	"github.com/cyrano/stt-service/pkg/api"
)

type Subscriber struct {
	ID        string
	Events    chan api.TranscriptEvent
	FinalOnly bool
}

type Stream struct {
	sessionID string
	logger    *slog.Logger

	mu          sync.RWMutex
	subscribers map[string]*Subscriber

	inboundSTT  stt.Provider
	outboundSTT stt.Provider

	startTime           time.Time
	firstAudioTime      time.Time
	firstAudioOnce      sync.Once
	firstTranscriptTime time.Time
	lastTranscriptTime  time.Time
	finalTranscripts    []api.TranscriptEvent

	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup
}

func NewStream(sessionID string, inboundSTT, outboundSTT stt.Provider, logger *slog.Logger) *Stream {
	ctx, cancel := context.WithCancel(context.Background())
	return &Stream{
		sessionID:   sessionID,
		logger:      logger,
		subscribers: make(map[string]*Subscriber),
		inboundSTT:  inboundSTT,
		outboundSTT: outboundSTT,
		ctx:         ctx,
		cancel:      cancel,
	}
}

func (s *Stream) Subscribe(id string, finalOnly bool) *Subscriber {
	s.mu.Lock()
	defer s.mu.Unlock()

	sub := &Subscriber{
		ID:        id,
		Events:    make(chan api.TranscriptEvent, 100),
		FinalOnly: finalOnly,
	}
	s.subscribers[id] = sub
	return sub
}

func (s *Stream) Unsubscribe(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if sub, ok := s.subscribers[id]; ok {
		close(sub.Events)
		delete(s.subscribers, id)
	}
}

func (s *Stream) Start(session *twilio.Session) {
	s.startTime = time.Now()
	s.wg.Add(4)

	go s.forwardAudio(session.InboundAudio, s.inboundSTT)
	go s.forwardAudio(session.OutboundAudio, s.outboundSTT)
	go s.mergeResults(s.inboundSTT.Results(), api.SpeakerInbound)
	go s.mergeResults(s.outboundSTT.Results(), api.SpeakerOutbound)
}

func (s *Stream) forwardAudio(audioCh <-chan twilio.AudioFrame, provider stt.Provider) {
	defer s.wg.Done()

	for {
		select {
		case <-s.ctx.Done():
			return
		case frame, ok := <-audioCh:
			if !ok {
				return
			}
			s.firstAudioOnce.Do(func() {
				s.firstAudioTime = time.Now()
				s.logger.Info("first audio chunk received")
			})
			if err := provider.SendAudio(frame.Data); err != nil {
				s.logger.Warn("failed to send audio to stt", "error", err)
			}
		}
	}
}

func (s *Stream) mergeResults(results <-chan stt.TranscriptResult, speaker api.Speaker) {
	defer s.wg.Done()

	for {
		select {
		case <-s.ctx.Done():
			return
		case result, ok := <-results:
			if !ok {
				return
			}

			now := time.Now()

			// Use firstAudioTime if available, otherwise startTime
			baseTime := s.firstAudioTime
			if baseTime.IsZero() {
				baseTime = s.startTime
			}

			// Speech ended at this point in real-time
			speechEndedAt := baseTime.Add(result.EndTime)
			// Actual latency = now - when the speech ended
			latency := now.Sub(speechEndedAt)
			if latency < 0 {
				latency = 0
			}

			event := api.TranscriptEvent{
				SessionID:  s.sessionID,
				Speaker:    speaker,
				Text:       result.Text,
				IsFinal:    result.IsFinal,
				Confidence: result.Confidence,
				Timestamp:  speechEndedAt,
				ReceivedAt: now,
				LatencyMs:  latency.Milliseconds(),
			}

			// Track timing and store final transcripts
			s.mu.Lock()
			if s.firstTranscriptTime.IsZero() {
				s.firstTranscriptTime = now
			}
			s.lastTranscriptTime = now
			if result.IsFinal {
				s.finalTranscripts = append(s.finalTranscripts, event)
			}
			s.mu.Unlock()

			s.fanout(event)
		}
	}
}

func (s *Stream) fanout(event api.TranscriptEvent) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	for _, sub := range s.subscribers {
		if sub.FinalOnly && !event.IsFinal {
			continue
		}

		select {
		case sub.Events <- event:
		default:
			s.logger.Warn("subscriber channel full", "subscriber", sub.ID)
		}
	}
}

func (s *Stream) Close() {
	// Send Finalize to flush remaining audio
	s.inboundSTT.Finalize()
	s.outboundSTT.Finalize()

	// Wait for final transcripts to arrive
	time.Sleep(1 * time.Second)

	// Now cancel and close
	s.cancel()

	s.inboundSTT.Close()
	s.outboundSTT.Close()

	s.wg.Wait()

	// Log consolidated final output
	s.logFinalOutput()

	s.mu.Lock()
	for _, sub := range s.subscribers {
		close(sub.Events)
	}
	s.subscribers = make(map[string]*Subscriber)
	s.mu.Unlock()
}

func (s *Stream) logFinalOutput() {
	s.mu.RLock()
	defer s.mu.RUnlock()

	if len(s.finalTranscripts) == 0 {
		return
	}

	var inboundText, outboundText string

	for _, t := range s.finalTranscripts {
		if t.Speaker == api.SpeakerInbound {
			if inboundText != "" {
				inboundText += " "
			}
			inboundText += t.Text
		} else {
			if outboundText != "" {
				outboundText += " "
			}
			outboundText += t.Text
		}
	}

	// Calculate end-to-end timing
	var timeToFirstTranscript, timeToLastTranscript, totalDuration int64

	if !s.firstAudioTime.IsZero() && !s.firstTranscriptTime.IsZero() {
		timeToFirstTranscript = s.firstTranscriptTime.Sub(s.firstAudioTime).Milliseconds()
	}
	if !s.firstAudioTime.IsZero() && !s.lastTranscriptTime.IsZero() {
		timeToLastTranscript = s.lastTranscriptTime.Sub(s.firstAudioTime).Milliseconds()
	}
	if !s.startTime.IsZero() && !s.lastTranscriptTime.IsZero() {
		totalDuration = s.lastTranscriptTime.Sub(s.startTime).Milliseconds()
	}

	s.logger.Info("========================================")
	s.logger.Info("=== FINAL TRANSCRIPT OUTPUT ===")
	s.logger.Info("========================================")
	s.logger.Info("timing summary",
		"session_id", s.sessionID,
		"first_audio_to_first_transcript_ms", timeToFirstTranscript,
		"first_audio_to_last_transcript_ms", timeToLastTranscript,
		"total_session_duration_ms", totalDuration,
		"total_final_segments", len(s.finalTranscripts),
	)

	if inboundText != "" {
		s.logger.Info("INBOUND (counterparty)", "transcript", inboundText)
	}
	if outboundText != "" {
		s.logger.Info("OUTBOUND (user)", "transcript", outboundText)
	}
	s.logger.Info("========================================")
}
