package twilio

import (
	"context"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

var upgrader = websocket.Upgrader{
	ReadBufferSize:  1024,
	WriteBufferSize: 1024,
	CheckOrigin:     func(r *http.Request) bool { return true },
}

type AudioFrame struct {
	Track     string
	Data      []byte
	Timestamp time.Time
}

type Session struct {
	StreamSid  string
	CallSid    string
	AccountSid string
	StartedAt  time.Time

	InboundAudio  chan AudioFrame
	OutboundAudio chan AudioFrame

	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup
}

func NewSession(streamSid, callSid, accountSid string) *Session {
	ctx, cancel := context.WithCancel(context.Background())
	return &Session{
		StreamSid:     streamSid,
		CallSid:       callSid,
		AccountSid:    accountSid,
		StartedAt:     time.Now(),
		InboundAudio:  make(chan AudioFrame, 100),
		OutboundAudio: make(chan AudioFrame, 100),
		ctx:           ctx,
		cancel:        cancel,
	}
}

func (s *Session) Close() {
	s.cancel()
	close(s.InboundAudio)
	close(s.OutboundAudio)
}

func (s *Session) Context() context.Context {
	return s.ctx
}

func (s *Session) Done() <-chan struct{} {
	return s.ctx.Done()
}

type Handler struct {
	logger       *slog.Logger
	onSession    func(*Session)
	onSessionEnd func(*Session)
}

func NewHandler(logger *slog.Logger, onSession func(*Session), onSessionEnd func(*Session)) *Handler {
	return &Handler{
		logger:       logger,
		onSession:    onSession,
		onSessionEnd: onSessionEnd,
	}
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		h.logger.Error("websocket upgrade failed", "error", err)
		return
	}
	defer conn.Close()

	var session *Session

	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			if websocket.IsUnexpectedCloseError(err, websocket.CloseGoingAway, websocket.CloseNormalClosure) {
				h.logger.Error("websocket read error", "error", err)
			}
			break
		}

		msg, err := ParseMessage(data)
		if err != nil {
			h.logger.Warn("failed to parse twilio message", "error", err)
			continue
		}

		switch msg.Event {
		case EventConnected:
			h.logger.Info("twilio stream connected")

		case EventStart:
			if msg.Start == nil {
				h.logger.Warn("start event missing payload")
				continue
			}
			session = NewSession(msg.Start.StreamSid, msg.Start.CallSid, msg.Start.AccountSid)
			h.logger.Info("stream started",
				"stream_sid", session.StreamSid,
				"call_sid", session.CallSid,
				"tracks", msg.Start.Tracks,
			)
			if h.onSession != nil {
				go h.onSession(session)
			}

		case EventMedia:
			if session == nil || msg.Media == nil {
				continue
			}
			audio, err := msg.Media.DecodeAudio()
			if err != nil {
				h.logger.Warn("failed to decode audio", "error", err)
				continue
			}

			frame := AudioFrame{
				Track:     msg.Media.Track,
				Data:      audio,
				Timestamp: time.Now(),
			}

			switch msg.Media.Track {
			case "inbound":
				select {
				case session.InboundAudio <- frame:
				default:
					h.logger.Warn("inbound audio channel full, dropping frame")
				}
			case "outbound":
				select {
				case session.OutboundAudio <- frame:
				default:
					h.logger.Warn("outbound audio channel full, dropping frame")
				}
			}

		case EventStop:
			h.logger.Info("stream stopped", "stream_sid", msg.StreamSid)
			if session != nil {
				session.Close()
				if h.onSessionEnd != nil {
					h.onSessionEnd(session)
				}
			}
			return
		}
	}

	if session != nil {
		session.Close()
		if h.onSessionEnd != nil {
			h.onSessionEnd(session)
		}
	}
}
