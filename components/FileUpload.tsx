import React, { useState, DragEvent, ChangeEvent } from 'react';
import { ArrowUpRight } from 'lucide-react';

interface FileUploadProps {
  onFileSelect: (file: File) => void;
  disabled: boolean;
}

const FolioEmblem: React.FC = () => (
  <svg
    viewBox="0 0 64 56"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-hidden="true"
    className="w-14 h-12"
  >
    <path
      d="M8 12.5C15.5 12.5 23.5 14.2 31.5 19V47.5C23.8 43 16 41.2 8 41.2V12.5Z"
      className="stroke-[#0A0A0A] fill-white"
      strokeWidth="1.4"
      strokeLinejoin="round"
    />
    <path
      d="M56 12.5C48.5 12.5 40.5 14.2 32.5 19V47.5C40.2 43 48 41.2 56 41.2V12.5Z"
      className="stroke-[#0A0A0A] fill-[#F5F5F5]"
      strokeWidth="1.4"
      strokeLinejoin="round"
    />
    <line x1="14" y1="22" x2="25" y2="23.5" stroke="#737373" strokeWidth="1.1" />
    <line x1="14" y1="27.5" x2="25" y2="29" stroke="#737373" strokeWidth="1.1" />
    <line x1="14" y1="33" x2="22" y2="34" stroke="#737373" strokeWidth="1.1" />
    <path
      d="M32 19V38.5L36.5 43"
      className="stroke-[#0A0A0A]"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const FileUpload: React.FC<FileUploadProps> = ({ onFileSelect, disabled }) => {
  const [isDragging, setIsDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) {
      if (file.name.toLowerCase().endsWith('.epub')) {
        setError(null);
        onFileSelect(file);
      } else {
        setError('请上传有效的 .epub 电子书文件');
      }
    }
    event.target.value = '';
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (!disabled) {
      setIsDragging(true);
    }
  };

  const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (!disabled) {
      setIsDragging(true);
    }
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();

    if (e.currentTarget.contains(e.relatedTarget as Node)) {
      return;
    }

    setIsDragging(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);

    if (disabled) return;

    const files = e.dataTransfer.files;
    if (files && files.length > 0) {
      const file = files[0];
      if (file.name.toLowerCase().endsWith('.epub')) {
        setError(null);
        onFileSelect(file);
      } else {
        setError('请上传有效的 .epub 电子书文件');
      }
    }
  };

  return (
    <div
      onDragOver={handleDragOver}
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`relative flex-1 flex flex-col justify-center group border transition-colors duration-100 ${
        disabled
          ? 'opacity-50 cursor-not-allowed border-[#D9D9D9] bg-[#F5F5F5]'
          : isDragging
            ? 'border-[#0A0A0A] border-2 bg-[#F5F5F5]'
            : 'border-[#0A0A0A] bg-white hover:bg-[#FAFAFA]'
      }`}
    >
      {/* Crisp monochrome printmaker tombo registration corners */}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute top-4 left-4 w-3 h-3 border-t border-l border-[#0A0A0A]"
      />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute top-4 right-4 w-3 h-3 border-t border-r border-[#0A0A0A]"
      />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute bottom-4 left-4 w-3 h-3 border-b border-l border-[#0A0A0A]"
      />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute bottom-4 right-4 w-3 h-3 border-b border-r border-[#0A0A0A]"
      />

      <input
        type="file"
        accept=".epub"
        onChange={handleFileChange}
        disabled={disabled}
        className="hidden"
        id="epub-upload"
      />

      <label
        htmlFor="epub-upload"
        className={`flex-1 flex flex-col items-center justify-center text-center w-full px-8 py-14 md:px-10 md:py-16 gap-6 ${
          disabled ? 'cursor-not-allowed' : 'cursor-pointer'
        }`}
      >
        <FolioEmblem />

        <div className="space-y-2 max-w-xs">
          <h3 className="font-serif text-2xl font-semibold tracking-wide text-[#0A0A0A]">
            {isDragging ? '释放以上传' : '上传 EPUB 电子书'}
          </h3>
          <p className="text-[13px] leading-relaxed text-[#404040]">
            拖拽或点击选择本地 .epub 文件
          </p>
        </div>

        <span className="inline-flex items-center gap-2 px-6 py-2.5 bg-[#0A0A0A] text-white text-[13px] font-medium tracking-wide group-hover:bg-[#262626] transition-colors duration-100 whitespace-nowrap">
          <span>选择文件</span>
          <ArrowUpRight className="w-3.5 h-3.5" />
        </span>

        {error && (
          <p
            role="alert"
            className="text-xs font-medium text-[#0A0A0A] bg-[#F2F2F2] border border-[#0A0A0A] px-3.5 py-1.5"
          >
            {error}
          </p>
        )}
      </label>
    </div>
  );
};

export default FileUpload;
