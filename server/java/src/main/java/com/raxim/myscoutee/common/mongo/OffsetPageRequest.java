package com.raxim.myscoutee.common.mongo;

import org.springframework.data.domain.Pageable;
import org.springframework.data.domain.Sort;

/** Preserves the requested row offset when the page size changes. */
public final class OffsetPageRequest implements Pageable {
    private final long offset;
    private final int pageSize;
    private final Sort sort;

    public OffsetPageRequest(long offset, int pageSize, Sort sort) {
        this.offset = Math.max(0L, offset);
        this.pageSize = Math.max(1, pageSize);
        this.sort = sort == null ? Sort.unsorted() : sort;
    }

    @Override
    public int getPageNumber() {
        return (int) Math.min(Integer.MAX_VALUE, offset / pageSize);
    }

    @Override
    public int getPageSize() {
        return pageSize;
    }

    @Override
    public long getOffset() {
        return offset;
    }

    @Override
    public Sort getSort() {
        return sort;
    }

    @Override
    public Pageable next() {
        return new OffsetPageRequest(offset + pageSize, pageSize, sort);
    }

    @Override
    public Pageable previousOrFirst() {
        return hasPrevious()
                ? new OffsetPageRequest(Math.max(0L, offset - pageSize), pageSize, sort)
                : first();
    }

    @Override
    public Pageable first() {
        return new OffsetPageRequest(0L, pageSize, sort);
    }

    @Override
    public Pageable withPage(int pageNumber) {
        return new OffsetPageRequest((long) Math.max(0, pageNumber) * pageSize, pageSize, sort);
    }

    @Override
    public boolean hasPrevious() {
        return offset > 0L;
    }
}
