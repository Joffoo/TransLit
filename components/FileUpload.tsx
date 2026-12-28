import React, { useState, DragEvent, ChangeEvent } from 'react';
import { Upload, FileUp } from 'lucide-react';

interface FileUploadProps {
  onFileSelect: (file: File) => void;
  disabled: boolean;
}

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
      className={`border border-dashed rounded-none transition-colors group ${
        disabled
          ? 'opacity-50 cursor-not-allowed border-neutral-300 bg-neutral-50'
          : isDragging
            ? 'border-black bg-neutral-100 ring-1 ring-black'
            : 'border-black hover:bg-neutral-50 bg-white'
      }`}
    >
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
        className={`flex flex-col items-center justify-center text-center w-full p-8 md:p-10 gap-4 ${
          disabled ? 'cursor-not-allowed' : 'cursor-pointer'
        }`}
      >
        <div
          className={`w-14 h-14 border border-black rounded-none flex items-center justify-center shrink-0 transition-colors ${
            isDragging
              ? 'bg-black text-white'
              : 'bg-white text-black group-hover:bg-black group-hover:text-white'
          }`}
        >
          {isDragging ? <FileUp className="w-7 h-7" /> : <Upload className="w-7 h-7" />}
        </div>

        <div className="space-y-1">
          <h3 className="font-mono uppercase tracking-widest text-base font-bold text-black">
            {isDragging ? '释放立即上传' : '上传 EPUB 电子书'}
          </h3>
          <p className="text-xs text-neutral-500">
            {isDragging ? '松开鼠标开始解析' : '点击选择或拖拽本地 .epub 文件到此处'}
          </p>
        </div>

        <span className="px-4 py-2 bg-black text-white text-xs font-mono font-bold uppercase tracking-wider group-hover:bg-neutral-800 transition-colors">
          选择本地 .epub 文件
        </span>

        {error && (
          <p className="text-xs text-white font-mono bg-black px-3 py-1 border border-black">
            {error}
          </p>
        )}
      </label>
    </div>
  );
};

export default FileUpload;
