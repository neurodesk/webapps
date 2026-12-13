// Reading a file getter can encode an entire movie. Display and archive
// controls may inspect files that already exist without starting that work.
export function materializedResultFile(result) {
  return result && Object.getOwnPropertyDescriptor(result, 'file')?.value;
}
