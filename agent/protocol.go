package main

type message struct {
	Type        string           `json:"type"`
	Token       string           `json:"token,omitempty"`
	Node        string           `json:"node,omitempty"`
	ID          string           `json:"id,omitempty"`
	Command     string           `json:"command,omitempty"`
	Project     string           `json:"project,omitempty"`
	Path        string           `json:"path,omitempty"`
	RemoteRoot  string           `json:"remoteRoot,omitempty"`
	ProjectRoot string           `json:"projectRoot,omitempty"`
	RemotePath  string           `json:"remotePath,omitempty"`
	Size        int64            `json:"size,omitempty"`
	Mode        uint32           `json:"mode,omitempty"`
	SHA256      string           `json:"sha256,omitempty"`
	Data        string           `json:"data,omitempty"`
	Skip        bool             `json:"skip,omitempty"`
	Error       string           `json:"error,omitempty"`
	Bytes       int64            `json:"bytes,omitempty"`
	Offset      int64            `json:"offset,omitempty"`
	Length      int64            `json:"length,omitempty"`
	Range       bool             `json:"range,omitempty"`
	Code        string           `json:"code,omitempty"`
	Intent      string           `json:"intent,omitempty"`
	Version     string           `json:"version,omitempty"`
	OldString   string           `json:"oldString,omitempty"`
	NewString   string           `json:"newString,omitempty"`
	ReplaceAll  bool             `json:"replaceAll,omitempty"`
	Info        *fsInfo          `json:"info,omitempty"`
	Entries     []fsEntry        `json:"entries,omitempty"`
	Write       *fsWriteOutcome  `json:"write,omitempty"`
	Edit        *fsEditOutcome   `json:"edit,omitempty"`
	Delete      *fsDeleteOutcome `json:"delete,omitempty"`
	Workdir     string           `json:"workdir,omitempty"`
	TimeoutMS   int              `json:"timeoutMs,omitempty"`
	Result      *result          `json:"result,omitempty"`
}

type fsInfo struct {
	Version string `json:"version"`
	Type    string `json:"type"`
	Size    int64  `json:"size,omitempty"`
}

type fsEntry struct {
	Name    string `json:"name"`
	Type    string `json:"type"`
	Path    string `json:"path"`
	Version string `json:"version,omitempty"`
	Size    int64  `json:"size,omitempty"`
}

type fsWriteOutcome struct {
	Operation string  `json:"operation"`
	Version   string  `json:"version"`
	Before    *string `json:"before"`
}

type fsEditOutcome struct {
	Version string `json:"version"`
	Before  string `json:"before"`
	After   string `json:"after"`
}

type fsDeleteOutcome struct {
	Before *string `json:"before"`
}

type result struct {
	ExitCode  *int   `json:"exitCode"`
	Signal    string `json:"signal,omitempty"`
	Stdout    string `json:"stdout"`
	Stderr    string `json:"stderr"`
	Cwd       string `json:"cwd"`
	Truncated bool   `json:"truncated"`
	TimedOut  bool   `json:"timedOut"`
}
