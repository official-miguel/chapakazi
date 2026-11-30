import { useCallback, useEffect, useRef, useState } from 'react'
import type { WordKey } from '../i18n'
import { AiFailure, blobToBase64, callAi } from '../search/ai'

// Listens for one short phrase. Uses the browser's own speech recognition (free, no server)
// where it exists. Where it does not (Firefox, some iPhones), it records up to 12 seconds and
// sends them to the ck-ai server function for speech-to-text, which needs an account.

type Recognition = {
  lang: string
  interimResults: boolean
  maxAlternatives: number
  continuous: boolean
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null
  onerror: ((event: { error: string }) => void) | null
  onend: (() => void) | null
  start: () => void
  abort: () => void
}
type RecognitionWindow = { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition }

const RecognitionClass =
  typeof window === 'undefined'
    ? undefined
    : ((window as RecognitionWindow).SpeechRecognition ?? (window as RecognitionWindow).webkitSpeechRecognition)

const canRecord = typeof window !== 'undefined' && typeof MediaRecorder !== 'undefined' && !!navigator.mediaDevices?.getUserMedia

export type SpeechLang = 'en' | 'sw'


const MAX_RECORD_MS = 12_000

export function useSpeech(lang: SpeechLang) {
  const [listening, setListening] = useState(false)
  const [live, setLive] = useState('')
  const [problem, setProblem] = useState<WordKey | null>(null)
  const recognition = useRef<Recognition | null>(null)
  const recorder = useRef<MediaRecorder | null>(null)

  const stop = useCallback(() => {
    recognition.current?.abort()
    if (recorder.current?.state === 'recording') recorder.current.stop()
  }, [])

  useEffect(() => stop, [stop])

  /** Listens once and calls `onText` with the best guesses (most likely first). */
  const listen = useCallback(
    (onText: (guesses: string[]) => void) => {
      setProblem(null)
      setLive('')
      if (RecognitionClass) {
        const r = new RecognitionClass()
        r.lang = lang === 'sw' ? 'sw-KE' : 'en-KE'
        r.interimResults = true
        r.maxAlternatives = 3
        r.continuous = false
        r.onresult = (event) => {
          const result = event.results[event.results.length - 1]
          setLive(result[0].transcript)
          if (result.isFinal) onText(Array.from({ length: result.length }, (_, i) => result[i].transcript))
        }
        r.onerror = (event) =>
          setProblem(
            event.error === 'not-allowed' || event.error === 'service-not-allowed'
              ? 'voice.micBlocked'
              : event.error === 'no-speech'
                ? 'voice.nothing'
                : 'voice.failed',
          )
        r.onend = () => setListening(false)
        recognition.current = r
        setListening(true)
        r.start()
        return
      }
      if (!canRecord) {
        setProblem('voice.unsupported')
        return
      }
      // Server fallback: record, then transcribe.
      void (async () => {
        let stream: MediaStream
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio: true })
        } catch {
          setProblem('voice.micBlocked')
          return
        }
        const chunks: Blob[] = []
        const rec = new MediaRecorder(stream)
        recorder.current = rec
        rec.ondataavailable = (e) => e.data.size && chunks.push(e.data)
        rec.onstop = async () => {
          stream.getTracks().forEach((t) => t.stop())
          setListening(false)
          if (!chunks.length) return setProblem('voice.nothing')
          const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' })
          try {
            const { text } = await callAi<{ text: string }>('transcribe', { audio: await blobToBase64(blob), mime: blob.type, lang })
            if (text.trim()) onText([text])
            else setProblem('voice.nothing')
          } catch (failure) {
            setProblem(failure instanceof AiFailure ? failure.key : 'voice.failed')
          }
        }
        setListening(true)
        rec.start()
        window.setTimeout(() => rec.state === 'recording' && rec.stop(), MAX_RECORD_MS)
      })()
    },
    [lang],
  )

  return { listen, stop, listening, live, problem, available: !!RecognitionClass || canRecord }
}
