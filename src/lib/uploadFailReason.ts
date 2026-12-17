/** 서버 처리 실패 메시지 → 사람이 읽을 이유 */
export function uploadFailReason(error?: string): string {
  const e = error || '';
  if (/premature end|truncated|unexpected end|corrupt|bad huffman|not a jpeg/i.test(e)) {
    return '파일이 끝까지 읽히지 않았어요. 갤러리에서 편집(회전·자르기)한 사진이면 "복사본으로 저장"한 뒤 그 사진을 올려 주세요.';
  }
  if (/unsupported image format|input file is missing|invalid data|moov atom/i.test(e)) {
    return '열 수 없는 파일이에요. 사진·영상이 맞는지 확인해 주세요.';
  }
  return '잠시 뒤 다시 올려 보세요. 계속 안 되면 알려 주세요.';
}
