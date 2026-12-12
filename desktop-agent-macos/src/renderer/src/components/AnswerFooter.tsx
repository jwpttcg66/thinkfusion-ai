import React, { useEffect, useRef, useState } from 'react';
import { Glyph } from './Glyph';

const COPY = ['M5 5h8v8H5z', 'M3 10H2V2h8v1'];
const FLAG = ['M3 14V3m0 1c4-4 6 3 10-1v6c-4 4-6-3-10 1'];
const SOUND = ['M2 6h3l3-3v10l-3-3H2z', 'M11 5a4 4 0 0 1 0 6m2-8a7 7 0 0 1 0 10'];
const MORE = ['M3 8h.01', 'M8 8h.01', 'M13 8h.01'];

export function AnswerFooter(props: {
  answerId: string;
  text: string;
  at?: number;
  statusText?: string;
  onQuote?: () => void;
  onShowDetails?: () => void;
}) {
  const feedbackKey = `thinkfusion:answer-feedback:${props.answerId}`;
  const [flagged, setFlagged] = useState(() => window.localStorage.getItem(feedbackKey) === 'flagged');
  const [notice, setNotice] = useState('');
  const [speaking, setSpeaking] = useState(false);
  const utterance = useRef<SpeechSynthesisUtterance | null>(null);
  const date = props.at ? new Date(props.at) : null;

  useEffect(() => () => {
    if (utterance.current) window.speechSynthesis.cancel();
  }, []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(props.text);
      setNotice('已复制');
    } catch {
      setNotice('复制失败');
    }
  }

  function toggleFeedback() {
    const next = !flagged;
    if (next) window.localStorage.setItem(feedbackKey, 'flagged');
    else window.localStorage.removeItem(feedbackKey);
    setFlagged(next);
    setNotice(next ? '已在本机标记' : '已取消标记');
  }

  function toggleSpeech() {
    if (speaking) {
      window.speechSynthesis.cancel();
      utterance.current = null;
      setSpeaking(false);
      return;
    }
    const speech = new SpeechSynthesisUtterance(props.text);
    const done = () => {
      if (utterance.current !== speech) return;
      utterance.current = null;
      setSpeaking(false);
    };
    speech.onend = done;
    speech.onerror = event => {
      done();
      if (event.error !== 'canceled' && event.error !== 'interrupted') setNotice('朗读不可用');
    };
    window.speechSynthesis.cancel();
    utterance.current = speech;
    setSpeaking(true);
    window.speechSynthesis.speak(speech);
  }

  return (
    <footer className="answer-footer" aria-label="回答操作">
      <button type="button" title="复制回答" aria-label="复制回答" onClick={() => void copy()}><Glyph paths={COPY} /></button>
      <button type="button" title="标记回答问题（仅本机）" aria-label="标记回答问题" aria-pressed={flagged} onClick={toggleFeedback}><Glyph paths={FLAG} /></button>
      {'speechSynthesis' in window && (
        <button type="button" title={speaking ? '停止朗读' : '朗读回答'} aria-label={speaking ? '停止朗读' : '朗读回答'} aria-pressed={speaking} onClick={toggleSpeech}><Glyph paths={SOUND} /></button>
      )}
      {(props.onQuote || props.onShowDetails) && (
        <details className="answer-footer-more">
          <summary title="更多回答操作" aria-label="更多回答操作"><Glyph paths={MORE} /></summary>
          <div className="answer-footer-menu">
            {props.onQuote && <button type="button" onClick={props.onQuote}>引用到输入框</button>}
            {props.onShowDetails && <button type="button" onClick={props.onShowDetails}>查看详情</button>}
          </div>
        </details>
      )}
      {date && <time dateTime={date.toISOString()} title={date.toLocaleString()}>{date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>}
      {props.statusText && <span className="answer-footer-status" aria-label={`任务状态：${props.statusText}`}>{props.statusText}</span>}
      <span role="status">{notice}</span>
    </footer>
  );
}
