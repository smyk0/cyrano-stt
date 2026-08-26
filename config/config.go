package config

import "time"

type Config struct {
	Server  ServerConfig  `mapstructure:"server"`
	STT     STTConfig     `mapstructure:"stt"`
	Metrics MetricsConfig `mapstructure:"metrics"`
}

type ServerConfig struct {
	Port            int           `mapstructure:"port"`
	ReadTimeout     time.Duration `mapstructure:"read_timeout"`
	WriteTimeout    time.Duration `mapstructure:"write_timeout"`
	ShutdownTimeout time.Duration `mapstructure:"shutdown_timeout"`
}

type STTConfig struct {
	Provider                string        `mapstructure:"provider"`
	APIKey                  string        `mapstructure:"api_key"`
	Model                   string        `mapstructure:"model"`
	Language                string        `mapstructure:"language"`
	EnableInterims          bool          `mapstructure:"enable_interims"`
	EnablePunctuation       bool          `mapstructure:"enable_punctuation"`
	ReconnectMaxAttempts    int           `mapstructure:"reconnect_max_attempts"`
	ReconnectInitialBackoff time.Duration `mapstructure:"reconnect_initial_backoff"`
	Keywords                []string      `mapstructure:"keywords"`       // e.g., ["cyrano:5", "twilio:3"]
	EndpointingMs           int           `mapstructure:"endpointing_ms"` // ms of silence before finalizing
}

type MetricsConfig struct {
	Enabled bool `mapstructure:"enabled"`
	Port    int  `mapstructure:"port"`
}

func Default() Config {
	return Config{
		Server: ServerConfig{
			Port:            8080,
			ReadTimeout:     5 * time.Second,
			WriteTimeout:    10 * time.Second,
			ShutdownTimeout: 30 * time.Second,
		},
		STT: STTConfig{
			Provider:                "deepgram",
			Model:                   "nova-2",
			Language:                "en-US",
			EnableInterims:          true,
			EnablePunctuation:       true,
			ReconnectMaxAttempts:    5,
			ReconnectInitialBackoff: 100 * time.Millisecond,
			Keywords: []string{
				"cyrano:10",
				"twilio:10",
				"whisper:8",
				"VAD:10",
				"counterparty:5",
				"conference:5",
				"API:5",
				"coaching:5",
				"cue:5",
			},
			EndpointingMs: 500, // wait 500ms of silence before finalizing
		},
		Metrics: MetricsConfig{
			Enabled: true,
			Port:    9090,
		},
	}
}
