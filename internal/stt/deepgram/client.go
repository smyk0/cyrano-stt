package deepgram

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/url"
	"sync"
	"time"

	"github.com/cyrano/stt-service/internal/stt"
	"github.com/gorilla/websocket"
)

const (
	deepgramWSURL = "wss://api.deepgram.com/v1/listen"
)

type Client struct {
	apiKey string
	model  string
	logger *slog.Logger

	conn    *websocket.Conn
	results chan stt.TranscriptResult

	mu     sync.Mutex
	closed bool
	ctx    context.Context
	cancel context.CancelFunc
}

func NewClient(apiKey, model string, logger *slog.Logger) *Client {
	return &Client{
		apiKey:  apiKey,
		model:   model,
		logger:  logger,
		results: make(chan stt.TranscriptResult, 100),
	}
}

func (c *Client) Connect(ctx context.Context, opts stt.ConnectOptions) error {
	c.ctx, c.cancel = context.WithCancel(ctx)

	params := url.Values{}
	params.Set("model", c.model)
	params.Set("encoding", "mulaw")
	params.Set("sample_rate", fmt.Sprintf("%d", opts.SampleRate))
	params.Set("channels", "1")
	params.Set("language", opts.Language)
	if opts.Interims {
		params.Set("interim_results", "true")
	}
	if opts.Punctuation {
		params.Set("punctuate", "true")
	}
	for _, kw := range opts.Keywords {
		params.Add("keywords", kw)
	}
	if opts.EndpointingMs > 0 {
		params.Set("endpointing", fmt.Sprintf("%d", opts.EndpointingMs))
	}
	params.Set("smart_format", "true")

	wsURL := fmt.Sprintf("%s?%s", deepgramWSURL, params.Encode())

	dialer := websocket.Dialer{
		HandshakeTimeout: 5 * time.Second,
	}

	headers := map[string][]string{
		"Authorization": {fmt.Sprintf("Token %s", c.apiKey)},
	}

	conn, _, err := dialer.DialContext(ctx, wsURL, headers)
	if err != nil {
		return fmt.Errorf("deepgram connect: %w", err)
	}

	c.conn = conn
	go c.readLoop()

	c.logger.Info("deepgram connected", "model", c.model)
	return nil
}

func (c *Client) SendAudio(data []byte) error {
	c.mu.Lock()
	defer c.mu.Unlock()

	if c.closed || c.conn == nil {
		return fmt.Errorf("connection closed")
	}

	return c.conn.WriteMessage(websocket.BinaryMessage, data)
}

func (c *Client) Results() <-chan stt.TranscriptResult {
	return c.results
}

func (c *Client) Finalize() {
	c.mu.Lock()
	if c.closed || c.conn == nil {
		c.mu.Unlock()
		return
	}
	c.mu.Unlock()

	c.logger.Info("sending finalize to deepgram")
	c.conn.WriteMessage(websocket.TextMessage, []byte(`{"type": "Finalize"}`))
}

func (c *Client) Close() error {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil
	}
	c.closed = true
	c.mu.Unlock()

	if c.conn != nil {
		c.conn.WriteMessage(websocket.TextMessage, []byte(`{"type": "CloseStream"}`))
		c.conn.Close()
	}

	if c.cancel != nil {
		c.cancel()
	}

	close(c.results)
	return nil
}

type deepgramResponse struct {
	Type        string        `json:"type"`
	Channel     channelResult `json:"channel"`
	IsFinal     bool          `json:"is_final"`
	SpeechFinal bool          `json:"speech_final"`
	Start       float64       `json:"start"`
	Duration    float64       `json:"duration"`
}

type channelResult struct {
	Alternatives []alternative `json:"alternatives"`
}

type alternative struct {
	Transcript string  `json:"transcript"`
	Confidence float64 `json:"confidence"`
}

func (c *Client) readLoop() {
	defer func() {
		c.mu.Lock()
		c.closed = true
		c.mu.Unlock()
	}()

	for {
		select {
		case <-c.ctx.Done():
			return
		default:
		}

		_, data, err := c.conn.ReadMessage()
		if err != nil {
			c.mu.Lock()
			wasClosed := c.closed
			c.mu.Unlock()
			if !wasClosed && !websocket.IsCloseError(err, websocket.CloseNormalClosure, websocket.CloseGoingAway) {
				c.logger.Error("deepgram read error", "error", err)
			}
			return
		}

		var resp deepgramResponse
		if err := json.Unmarshal(data, &resp); err != nil {
			c.logger.Warn("failed to parse deepgram response", "error", err)
			continue
		}

		if resp.Type != "Results" || len(resp.Channel.Alternatives) == 0 {
			continue
		}

		alt := resp.Channel.Alternatives[0]
		if alt.Transcript == "" {
			continue
		}

		result := stt.TranscriptResult{
			Text:       alt.Transcript,
			IsFinal:    resp.IsFinal,
			Confidence: alt.Confidence,
			StartTime:  time.Duration(resp.Start * float64(time.Second)),
			EndTime:    time.Duration((resp.Start + resp.Duration) * float64(time.Second)),
		}

		select {
		case c.results <- result:
		default:
			c.logger.Warn("results channel full, dropping transcript")
		}
	}
}
