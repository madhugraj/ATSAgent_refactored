{{- define "atsagent.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "atsagent.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "atsagent.labels" -}}
app.kubernetes.io/name: {{ include "atsagent.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: ats-agent
{{- end -}}

{{- define "atsagent.parserUrl" -}}
http://{{ include "atsagent.fullname" . }}-parser.{{ .Release.Namespace }}.svc.cluster.local:{{ .Values.parser.service.port }}
{{- end -}}

{{/*
Phase 9 Python services (docs/refactor/phase9c-switchover-plan.md §D). The
fixed table: values key -> object-name suffix, SERVICE_NAME / image suffix,
and the env prefix the app reads (<PREFIX>_SHADOW_URL, <PREFIX>_SERVICE_MODE).
"parser-py", never "parser": <fullname>-parser is the TypeScript parser worker.
*/}}
{{- define "atsagent.pythonServices" -}}
parser: { name: parser-py, service: parser, env: PARSER }
matchingMl: { name: matching-ml, service: matching-ml, env: MATCHING }
analyticsMl: { name: analytics-ml, service: analytics-ml, env: ANALYTICS }
{{- end -}}

{{/*
Mode of one Python service: "off", "shadow" or "on". YAML 1.1 reads an
unquoted off/on as a boolean: false is taken as off (the safe reading); true
fails, because it is not clear whether "on" or "shadow" was meant.
Call with (dict "key" <values key> "cfg" <its values>).
*/}}
{{- define "atsagent.pyMode" -}}
{{- $m := .cfg.mode -}}
{{- if kindIs "bool" $m -}}
{{- if $m -}}
{{- fail (printf "pythonServices.%s.mode is the boolean true (YAML reads an unquoted on as true): write mode: \"on\" or mode: \"shadow\"" .key) -}}
{{- else -}}
off
{{- end -}}
{{- else -}}
{{- $s := toString (default "off" $m) -}}
{{- if has $s (list "off" "shadow" "on") -}}
{{- $s -}}
{{- else -}}
{{- fail (printf "pythonServices.%s.mode must be \"off\", \"shadow\" or \"on\", got %q" .key $s) -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/* Object name of one Python service. (dict "root" $ "def" <table row>) */}}
{{- define "atsagent.pyName" -}}
{{- printf "%s-%s" (include "atsagent.fullname" .root) .def.name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/*
Image of one Python service: image.repository defaults to the app image's
repository plus "-<service>", the tag to the app tag; a digest, when set, pins
repository@sha256:… and wins over the tag. (dict "root" $ "key" … "def" … "cfg" …)
*/}}
{{- define "atsagent.pyImage" -}}
{{- $img := .cfg.image | default dict -}}
{{- $repo := $img.repository | default (printf "%s-%s" .root.Values.image.repository .def.service) -}}
{{- if $img.digest -}}
{{- if not (regexMatch "^sha256:[a-f0-9]{64}$" $img.digest) -}}
{{- fail (printf "pythonServices.%s.image.digest must be sha256:<64 hex>" .key) -}}
{{- end -}}
{{- printf "%s@%s" $repo $img.digest -}}
{{- else if $img.tag -}}
{{- printf "%s:%s" $repo $img.tag -}}
{{- else -}}
{{- printf "%s:%s" $repo (required "image.tag is required (short SHA)" .root.Values.image.tag) -}}
{{- end -}}
{{- end -}}

{{/*
Env the app Deployment gets for the Python services: for each service in
shadow or on, <PREFIX>_SHADOW_URL (in-namespace Service DNS name, built from
the release, never a hard-coded namespace) and <PREFIX>_SERVICE_MODE. A
service that is off adds nothing, so the app's shadow call stays a no-op.
These names belong to this block alone: env.plain may not set them.
*/}}
{{- define "atsagent.pythonServicesAppEnv" -}}
{{- $root := . -}}
{{- $table := include "atsagent.pythonServices" . | fromYaml -}}
{{- range $key, $def := $table -}}
{{- range $suffix := list "_SHADOW_URL" "_SERVICE_MODE" -}}
{{- if hasKey ($root.Values.env.plain | default dict) (printf "%s%s" $def.env $suffix) -}}
{{- fail (printf "env.plain.%s%s: set pythonServices.%s.mode instead; the chart owns this variable" $def.env $suffix $key) -}}
{{- end -}}
{{- end -}}
{{- $cfg := index ($root.Values.pythonServices | default dict) $key | default dict -}}
{{- $mode := include "atsagent.pyMode" (dict "key" $key "cfg" $cfg) -}}
{{- if ne $mode "off" }}
- name: {{ $def.env }}_SHADOW_URL
  value: {{ printf "http://%s.%s.svc:%v" (include "atsagent.pyName" (dict "root" $root "def" $def)) $root.Release.Namespace ($root.Values.pythonServices.port | default 8080) | quote }}
- name: {{ $def.env }}_SERVICE_MODE
  value: {{ $mode | quote }}
{{- end -}}
{{- end -}}
{{- end -}}
