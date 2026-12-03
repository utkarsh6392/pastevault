FROM alpine:3.20

RUN apk add --no-cache postgresql16-client tzdata \
    && adduser -D -u 1001 backup

COPY backup.sh /usr/local/bin/backup.sh
RUN sed -i 's/\r$//' /usr/local/bin/backup.sh \
    && chmod 755 /usr/local/bin/backup.sh \
    && mkdir -p /backups \
    && chown -R backup:backup /backups

USER backup

ENTRYPOINT ["/usr/local/bin/backup.sh"]