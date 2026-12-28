import React, { useState } from 'react';
import { ChevronRight, Settings, X } from 'lucide-react';
import FileUpload from './FileUpload';
import logoUrl from '../logo.svg';
import einkMonochromeBookUrl from '../src/assets/images/eink_monochrome_book_1798452389136.jpg';

export interface LandingAtelierProps {
  apiConfigured: boolean;
  apiStatusLabel: string;
  sourceLanguageSummaryLabel: string;
  strategyLabel: string;
  enableGlossary: boolean;
  smartSkip: boolean;
  isDecisionConfigured: boolean;
  decisionModelName: string;
  isWorking: boolean;
  exportNotification: {
    type: 'success' | 'error' | 'process';
    message: string;
    downloadUrl?: string;
    fileName?: string;
  } | null;
  onDismissNotification: () => void;
  onOpenSettings: (tab: 'api' | 'prefs') => void;
  onFileSelect: (file: File) => void;
}

export const LandingAtelier: React.FC<LandingAtelierProps> = ({
  apiConfigured,
  apiStatusLabel,
  sourceLanguageSummaryLabel,
  strategyLabel,
  enableGlossary,
  smartSkip,
  isDecisionConfigured,
  decisionModelName,
  isWorking,
  exportNotification,
  onDismissNotification,
  onOpenSettings,
  onFileSelect
}) => {
  const [imageFailed, setImageFailed] = useState(false);

  const activeConfigTokens = [
    sourceLanguageSummaryLabel,
    strategyLabel,
    enableGlossary ? '术语库' : null,
    smartSkip ? '智能跳页' : null,
    isDecisionConfigured ? `决策模型：${decisionModelName}` : '决策模型：未配置'
  ].filter(Boolean) as string[];

  return (
    <div className="relative flex-1 flex flex-col min-h-0 bg-white text-[#0A0A0A]">
      {/* Architectural E-Ink Top Bar */}
      <header className="h-16 px-5 md:px-10 bg-white border-b border-[#0A0A0A] flex items-center justify-between gap-6 shrink-0 z-10">
        <div className="flex items-center gap-3 shrink-0">
          <img
            src={logoUrl}
            alt="TransLit Logo"
            className="w-7 h-7 object-contain shrink-0"
          />
          <span className="font-serif text-[22px] font-semibold tracking-[0.06em] text-[#0A0A0A] leading-none whitespace-nowrap">
            TransLit
          </span>
        </div>

        <button
          type="button"
          onClick={() => onOpenSettings('api')}
          aria-label="打开 API 与模型设置"
          className="h-9 px-3.5 border border-[#0A0A0A] bg-white hover:bg-[#F2F2F2] text-xs text-[#0A0A0A] inline-flex items-center gap-2.5 shrink-0 max-w-[65%] sm:max-w-[340px] transition-colors duration-100"
        >
          <span
            aria-hidden="true"
            className={`w-2 h-2 shrink-0 ${
              apiConfigured ? 'bg-[#0A0A0A]' : 'border border-[#0A0A0A] bg-white'
            }`}
          />
          <span className="font-mono text-[11.5px] font-medium truncate">{apiStatusLabel}</span>
          <Settings className="w-3.5 h-3.5 text-[#0A0A0A] shrink-0" />
        </button>
      </header>

      {/* Optional Notification Ribbon */}
      {exportNotification && (
        <div className="px-5 md:px-10 py-2.5 flex items-center justify-between text-xs shrink-0 border-b border-[#0A0A0A] bg-[#F5F5F5] text-[#0A0A0A]">
          <span className="font-medium">{exportNotification.message}</span>
          <button
            type="button"
            onClick={onDismissNotification}
            aria-label="关闭通知"
            className="text-[#0A0A0A] hover:bg-[#E5E5E5] p-1"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Main Silent E-Ink Gallery Stage */}
      <main className="relative flex-1 overflow-y-auto custom-scrollbar flex items-center bg-white">
        <div className="w-full max-w-[1180px] mx-auto px-5 sm:px-8 md:px-12 py-10 lg:py-12">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 xl:gap-12 items-stretch">
            {/* Left Column: High-Key Monochrome Book Plate */}
            <div className="lg:col-span-7 flex flex-col justify-between gap-6">
              <div className="relative flex-1 min-h-[240px] aspect-[16/10] w-full overflow-hidden border border-[#D9D9D9] bg-[#F5F5F5]">
                {!imageFailed ? (
                  <img
                    src={einkMonochromeBookUrl}
                    alt="白色纸面上的线装书与黑色书签丝带"
                    referrerPolicy="no-referrer"
                    onError={() => setImageFailed(true)}
                    className="w-full h-full object-cover grayscale contrast-[1.04]"
                  />
                ) : (
                  <div className="w-full h-full bg-[#F5F5F5]" />
                )}
              </div>

              {/* Active Configuration Colophon */}
              <div className="pt-4 border-t border-[#0A0A0A] flex flex-wrap items-center justify-between gap-x-6 gap-y-2 text-xs">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[#3A3A3A]">
                  <span className="font-semibold text-[#0A0A0A]">当前配置：</span>
                  {activeConfigTokens.map((token, index) => (
                    <React.Fragment key={token}>
                      {index > 0 && (
                        <span className="text-[#767676]" aria-hidden="true">
                          ·
                        </span>
                      )}
                      <span className="whitespace-nowrap">{token}</span>
                    </React.Fragment>
                  ))}
                </div>

                <button
                  type="button"
                  onClick={() => onOpenSettings('prefs')}
                  className="text-xs font-semibold text-[#0A0A0A] underline underline-offset-4 decoration-[#0A0A0A] hover:opacity-70 shrink-0 inline-flex items-center gap-1 transition-opacity whitespace-nowrap"
                >
                  <span>调整设置</span>
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            {/* Right Column: Tactile E-Ink Upload Pedestal */}
            <div className="lg:col-span-5 flex flex-col">
              <div className="flex-1 flex flex-col">
                <FileUpload onFileSelect={onFileSelect} disabled={isWorking} />
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
};

export default LandingAtelier;
